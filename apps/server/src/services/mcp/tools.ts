import { createHash } from "node:crypto";
import { Ajv, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  mcpJsonObjectSchema,
  type DynamicTool,
  type McpPreparedSession,
  type McpSessionBinding,
  type McpTool,
  type ToolCallResponse,
} from "@bb/domain";
import { ApiError } from "../../errors.js";
import { callHostOnlineRpcForWork } from "../hosts/online-rpc.js";
import type { AppDeps, WorkSessionDeps } from "../../types.js";
import {
  mcpCallUnconfirmed,
  mcpSessionStale,
  mcpToolDenied,
  mcpToolUnknown,
} from "./errors.js";
import type { McpSessionService } from "./sessions.js";
import type { McpSessionPolicy } from "./sessions.js";

export interface McpToolTarget {
  serverName: string;
  tool: McpTool;
  validator: ValidateFunction;
}

interface McpToolCallArgs {
  arguments: unknown;
  binding: McpSessionBinding;
  callId: string;
  environmentId: string;
  hostId: string;
  policy: McpSessionPolicy;
  threadId: string;
  turnId: string;
  toolName: string;
  workspacePath: string;
}

type McpToolDeps = WorkSessionDeps &
  Pick<AppDeps, "machineAuth" | "pendingInteractions">;

function hashPrefix(value: string, length: number): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

function providerToolName(serverName: string, toolName: string): string {
  return `mcp_${hashPrefix(serverName, 16)}_${hashPrefix(toolName, 32)}`;
}

function toolDescription(serverName: string, tool: McpTool): string {
  const identity = `MCP tool from ${serverName}/${tool.name}.`;
  return tool.description ? `${identity} ${tool.description}` : identity;
}

function schemaDialect(tool: McpTool): string | null {
  const schema = tool.inputSchema;
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    return null;
  }
  const dialect = schema.$schema;
  return typeof dialect === "string" ? dialect : null;
}

function validatorFor(tool: McpTool) {
  const dialect = schemaDialect(tool);
  if (
    dialect !== null &&
    dialect !== "https://json-schema.org/draft/2020-12/schema" &&
    dialect !== "http://json-schema.org/draft-07/schema#" &&
    dialect !== "https://json-schema.org/draft-07/schema#"
  ) {
    throw new ApiError(
      400,
      "mcp_tool_schema_unsupported",
      "MCP tool input schema uses an unsupported JSON Schema dialect.",
    );
  }
  const ajv =
    dialect === "http://json-schema.org/draft-07/schema#" ||
    dialect === "https://json-schema.org/draft-07/schema#"
      ? new Ajv({ allErrors: true, ownProperties: true, strict: false })
      : new Ajv2020({ allErrors: true, ownProperties: true, strict: false });
  try {
    return ajv.compile(tool.inputSchema);
  } catch {
    throw new ApiError(
      400,
      "mcp_tool_schema_invalid",
      "MCP tool input schema is invalid.",
    );
  }
}

function parseToolArguments(target: McpToolTarget, arguments_: unknown) {
  const parsedArguments = mcpJsonObjectSchema.safeParse(arguments_);
  if (!parsedArguments.success || !target.validator(parsedArguments.data)) {
    throw new ApiError(
      400,
      "mcp_tool_arguments_invalid",
      "MCP tool arguments do not match its input schema.",
    );
  }
  return parsedArguments.data;
}

export class McpToolCatalog {
  private dynamicTools: DynamicTool[] | null = null;
  private readonly targets = new Map<string, McpToolTarget>();

  register(session: McpPreparedSession): DynamicTool[] {
    if (this.dynamicTools !== null) return this.dynamicTools;
    const dynamicTools: DynamicTool[] = [];
    const targets = new Map<string, McpToolTarget>();
    for (const catalog of session.catalogs) {
      for (const tool of catalog.tools) {
        const name = providerToolName(catalog.serverName, tool.name);
        if (this.targets.has(name) || targets.has(name)) {
          throw new ApiError(
            409,
            "mcp_tool_name_collision",
            "MCP tool names conflict",
          );
        }
        targets.set(name, {
          serverName: catalog.serverName,
          tool,
          validator: validatorFor(tool),
        });
        dynamicTools.push({
          description: toolDescription(catalog.serverName, tool),
          inputSchema: tool.inputSchema,
          name,
        });
      }
    }
    for (const [name, target] of targets) this.targets.set(name, target);
    this.dynamicTools = dynamicTools;
    return dynamicTools;
  }

  target(name: string): McpToolTarget | null {
    return this.targets.get(name) ?? null;
  }
}

export class McpToolService {
  private readonly activeCalls = new Map<string, Set<AbortController>>();

  constructor(private readonly sessions: McpSessionService) {}

  async invoke(
    deps: McpToolDeps,
    args: McpToolCallArgs,
    signal: AbortSignal,
  ): Promise<ToolCallResponse> {
    const controller = new AbortController();
    const calls = this.activeCalls.get(args.threadId) ?? new Set();
    calls.add(controller);
    this.activeCalls.set(args.threadId, calls);
    const combinedSignal = AbortSignal.any([signal, controller.signal]);
    try {
      let target = this.sessions.toolTarget(args.binding, args.toolName);
      let parsedArguments =
        target === null ? null : parseToolArguments(target, args.arguments);
      const recovered =
        (await this.sessions.recover(
          deps,
          { binding: args.binding, threadId: args.threadId },
          combinedSignal,
        )) ??
        (await this.sessions.recoverCandidate(
          deps,
          { binding: args.binding, threadId: args.threadId },
          combinedSignal,
        )) ??
        (await this.sessions.recoverBound(
          deps,
          {
            binding: args.binding,
            environmentId: args.environmentId,
            hostId: args.hostId,
            policy: args.policy,
            threadId: args.threadId,
            workspacePath: args.workspacePath,
          },
          combinedSignal,
        ));
      if (recovered === null) throw mcpSessionStale();
      const scope = this.sessions.scopeForBinding(args.binding);
      if (
        scope === null ||
        scope.environmentId !== args.environmentId ||
        scope.hostId !== args.hostId ||
        scope.threadId !== args.threadId ||
        scope.workspacePath !== args.workspacePath
      ) {
        throw mcpSessionStale();
      }
      target ??= this.sessions.toolTarget(args.binding, args.toolName);
      if (target === null) throw mcpToolUnknown();
      parsedArguments ??= parseToolArguments(target, args.arguments);
      const policy = args.policy;
      if (
        policy.permissionMode !== "full" &&
        !this.sessions.hasGrant(
          args.binding,
          target.serverName,
          target.tool.name,
        )
      ) {
        if (policy.permissionEscalation === "deny") {
          throw mcpToolDenied(target.serverName, target.tool.name);
        }
        const approval = await deps.pendingInteractions.requestCoreInteraction({
          payload: {
            availableDecisions: ["allow_once", "allow_for_session", "deny"],
            kind: "approval",
            reason: null,
            subject: {
              itemId: args.callId,
              kind: "tool_use",
              presentation: {
                icon: { glyph: "shield-check" },
                label: {
                  completed: "MCP tool approval completed",
                  pending: "MCP tool approval required",
                },
                title: `Allow MCP tool ${target.serverName}/${target.tool.name}?`,
              },
              tool: `${target.serverName}/${target.tool.name}`,
            },
          },
          signal: combinedSignal,
          threadId: args.threadId,
          timeoutMs: 10 * 60_000,
          turnId: args.turnId,
        });
        if (
          approval.outcome !== "resolved" ||
          approval.resolution.decision === "deny"
        ) {
          throw mcpToolDenied(target.serverName, target.tool.name);
        }
        if (approval.resolution.decision === "allow_for_session") {
          this.sessions.grant(
            args.binding,
            target.serverName,
            target.tool.name,
          );
        }
      }
      try {
        const result = await callHostOnlineRpcForWork(deps, {
          command: {
            type: "mcp.tools.call",
            arguments: parsedArguments,
            binding: args.binding,
            callId: args.callId,
            scope,
            serverName: target.serverName,
            toolName: target.tool.name,
          },
          hostId: args.hostId,
          signal: combinedSignal,
          timeoutMs: 30_000,
        });
        return {
          contentItems: [],
          mcpResult: result,
          success: result.isError !== true,
        };
      } catch (error) {
        if (
          error instanceof ApiError &&
          ["command_timeout", "host_unavailable", "request_cancelled"].includes(
            error.body.code,
          )
        ) {
          throw mcpCallUnconfirmed(target.serverName, target.tool.name);
        }
        throw error;
      }
    } finally {
      calls.delete(controller);
      if (calls.size === 0) this.activeCalls.delete(args.threadId);
    }
  }

  cancelThread(threadId: string): void {
    for (const controller of this.activeCalls.get(threadId) ?? []) {
      controller.abort();
    }
  }

  dispose(): void {
    for (const threadId of this.activeCalls.keys()) {
      this.cancelThread(threadId);
    }
  }
}
