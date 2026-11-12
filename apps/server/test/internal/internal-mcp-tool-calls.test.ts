import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { upsertProjectExecutionDefaults } from "@bb/db";
import {
  encodeClientTurnRequestIdNumber,
  threadScope,
  turnScope,
} from "@bb/domain";
import { setPluginAgentContributions } from "../../src/services/plugins/plugin-agent-contributions.js";
import type { PluginAgentToolRecord } from "../../src/services/plugins/plugin-api.js";
import { resolveActiveTurnMcpPolicy } from "../../src/services/threads/thread-execution-plan.js";
import { internalAuthHeaders } from "../helpers/commands.js";
import { readJson } from "../helpers/json.js";
import { registerHostRpcResponder } from "../helpers/host-rpc.js";
import {
  seedEnvironment,
  seedEvent,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

function dynamicToolName(serverName: string, toolName: string): string {
  const hash = (value: string, length: number) =>
    createHash("sha256").update(value).digest("hex").slice(0, length);
  return `mcp_${hash(serverName, 16)}_${hash(toolName, 32)}`;
}

describe("internal MCP tool calls", () => {
  it("reconstructs MCP policy from each active turn", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "mcp-policy-host",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
      });
      const fullRequest = encodeClientTurnRequestIdNumber({ value: 1 });
      const autoRequest = encodeClientTurnRequestIdNumber({ value: 2 });
      for (const [sequence, turnId, requestId, permissionMode, initiator] of [
        [1, "turn-full", fullRequest, "full", "user"],
        [4, "turn-auto", autoRequest, "auto", "agent"],
      ] as const) {
        seedEvent(harness.deps, {
          data: {
            direction: "outbound",
            execution: {
              model: "gpt-5",
              permissionMode,
              reasoningLevel: "medium",
              serviceTier: "default",
              source: "client/turn/requested",
            },
            initiator,
            input: [{ text: "MCP policy", type: "text" }],
            request: { method: "turn/start", params: {} },
            requestId,
            senderThreadId: null,
            source: "tell",
            target: { kind: "new-turn" },
          },
          environmentId: environment.id,
          providerThreadId: `provider-${turnId}`,
          sequence,
          scope: threadScope(),
          threadId: thread.id,
          type: "client/turn/requested",
        });
        seedTurnStarted(harness.deps, {
          environmentId: environment.id,
          sequence: sequence + 1,
          threadId: thread.id,
          turnId,
        });
        seedEvent(harness.deps, {
          data: { clientRequestId: requestId },
          environmentId: environment.id,
          providerThreadId: `provider-${turnId}`,
          sequence: sequence + 2,
          scope: turnScope(turnId),
          threadId: thread.id,
          type: "turn/input/accepted",
        });
      }

      expect(
        resolveActiveTurnMcpPolicy(harness.deps, {
          threadId: thread.id,
          turnId: "turn-full",
        }),
      ).toEqual({ permissionEscalation: null, permissionMode: "full" });
      expect(
        resolveActiveTurnMcpPolicy(harness.deps, {
          threadId: thread.id,
          turnId: "turn-auto",
        }),
      ).toEqual({ permissionEscalation: "deny", permissionMode: "auto" });
    });
  });

  it("keeps a plugin tool with an MCP-like name on the plugin route", async () => {
    await withTestHarness(async (harness) => {
      const record = { name: "mcp_custom" } as PluginAgentToolRecord;
      setPluginAgentContributions({
        findAgentTool: (name) =>
          name === record.name ? { pluginId: "fixture", record } : undefined,
        invokeAgentTool: async () => ({ contentItems: [], success: true }),
        listAgentTools: () => [],
        listInstructionContributions: () => [],
        listSkillRootContributions: () => [],
        resolveMention: async () => ({ error: "unused", ok: false }),
      });
      try {
        const { host, session } = seedHostSession(harness.deps, {
          id: "mcp-plugin-name-host",
        });
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
        });
        const environment = seedEnvironment(harness.deps, {
          hostId: host.id,
          projectId: project.id,
        });
        const thread = seedThread(harness.deps, {
          environmentId: environment.id,
          projectId: project.id,
        });

        const response = await harness.app.request(
          "/internal/session/tool-call",
          {
            body: JSON.stringify({
              arguments: {},
              callId: "plugin-mcp-name",
              mcpSession: { sessionId: "not-an-mcp-session", snapshotHash: "x" },
              providerThreadId: "provider-mcp-name",
              sessionId: session.id,
              threadId: thread.id,
              tool: record.name,
              turnId: "turn-mcp-name",
            }),
            headers: internalAuthHeaders(harness),
            method: "POST",
          },
        );

        expect(response.status).toBe(200);
        await expect(readJson(response)).resolves.toMatchObject({
          success: true,
        });
      } finally {
        setPluginAgentContributions(undefined);
      }
    });
  });

  it("recovers a runtime-bound catalog before looking up a restarted server target", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "mcp-internal-recovery-host",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/mcp-internal-recovery",
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        path: "/tmp/mcp-internal-recovery",
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
        status: "active",
      });
      upsertProjectExecutionDefaults(harness.db, {
        model: "test-model",
        permissionMode: "full",
        projectId: project.id,
        providerId: thread.providerId,
        reasoningLevel: "medium",
        serviceTier: "default",
      });
      const binding = { sessionId: "mcp-recovered", snapshotHash: "snapshot" };
      const requestId = encodeClientTurnRequestIdNumber({ value: 1 });
      seedEvent(harness.deps, {
        data: {
          direction: "outbound",
          execution: {
            model: "test-model",
            permissionMode: "full",
            reasoningLevel: "medium",
            serviceTier: "default",
            source: "client/turn/requested",
          },
          initiator: "user",
          input: [{ text: "Recover MCP", type: "text" }],
          request: { method: "turn/start", params: {} },
          requestId,
          senderThreadId: null,
          source: "tell",
          target: { kind: "new-turn" },
        },
        environmentId: environment.id,
        providerThreadId: "provider-mcp-recovery",
        sequence: 1,
        scope: threadScope(),
        threadId: thread.id,
        type: "client/turn/requested",
      });
      seedTurnStarted(harness.deps, {
        environmentId: environment.id,
        sequence: 2,
        threadId: thread.id,
        turnId: "turn-mcp-recovery",
      });
      seedEvent(harness.deps, {
        data: { clientRequestId: requestId },
        environmentId: environment.id,
        providerThreadId: "provider-mcp-recovery",
        sequence: 3,
        scope: turnScope("turn-mcp-recovery"),
        threadId: thread.id,
        type: "turn/input/accepted",
      });
      const calls: string[] = [];
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle(request) {
          switch (request.command.type) {
            case "mcp.session.recover":
              calls.push(request.command.type);
              return {
                ok: true,
                result: {
                  session: {
                    binding,
                    catalogs: [
                      {
                        capabilities: {},
                        prompts: [],
                        protocolVersion: "2025-11-25",
                        resources: [],
                        resourceTemplates: [],
                        serverName: "fixture",
                        tools: [
                          {
                            inputSchema: {
                              additionalProperties: false,
                              properties: { value: { type: "string" } },
                              required: ["value"],
                              type: "object",
                            },
                            name: "inspect",
                          },
                        ],
                      },
                    ],
                  },
                },
              };
            case "mcp.tools.call":
              calls.push(request.command.type);
              return {
                ok: true,
                result: { content: [{ text: "recovered", type: "text" }] },
              };
            default:
              throw new Error(`Unexpected MCP command ${request.command.type}`);
          }
        },
      });

      const response = await harness.app.request(
        "/internal/session/tool-call",
        {
          body: JSON.stringify({
            arguments: { value: "literal" },
            callId: "call-mcp-recovery",
            mcpSession: binding,
            providerThreadId: "provider-mcp-recovery",
            sessionId: session.id,
            threadId: thread.id,
            tool: dynamicToolName("fixture", "inspect"),
            turnId: "turn-mcp-recovery",
          }),
          headers: internalAuthHeaders(harness),
          method: "POST",
        },
      );

      expect(response.status).toBe(200);
      await expect(readJson(response)).resolves.toMatchObject({
        mcpResult: { content: [{ text: "recovered" }] },
        success: true,
      });
      expect(calls).toEqual(["mcp.session.recover", "mcp.tools.call"]);
    });
  });
});
