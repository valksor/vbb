import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listPendingInteractionsByThread } from "@bb/db";
import { mcpPreparedSessionSchema, type McpPreparedSession } from "@bb/domain";
import { McpToolCatalog } from "../../../src/services/mcp/tools.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../../helpers/seed.js";
import { registerHostRpcResponder } from "../../helpers/host-rpc.js";
import {
  withTestHarness,
  type TestAppHarness,
} from "../../helpers/test-app.js";

interface ToolFixture {
  environmentId: string;
  hostId: string;
  hostSessionId: string;
  threadId: string;
  workspacePath: string;
}

function seedToolFixture(harness: TestAppHarness): ToolFixture {
  const { host, session } = seedHostSession(harness.deps, {
    id: "mcp-tool-host",
  });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: "/tmp/mcp-tools",
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    path: "/tmp/mcp-tools",
    projectId: project.id,
    status: "ready",
  });
  const thread = seedThread(harness.deps, {
    environmentId: environment.id,
    projectId: project.id,
  });
  return {
    environmentId: environment.id,
    hostId: host.id,
    hostSessionId: session.id,
    threadId: thread.id,
    workspacePath: environment.path ?? "",
  };
}

async function configureFixture(harness: TestAppHarness): Promise<void> {
  await writeFile(
    join(harness.config.dataDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        fixture: { type: "http", url: "https://mcp.example.test" },
      },
    }),
  );
}

function sessionFor(request: {
  command: {
    preparationId: string;
    snapshotHash: string;
  };
}): McpPreparedSession {
  return mcpPreparedSessionSchema.parse({
    binding: {
      sessionId: request.command.preparationId,
      snapshotHash: request.command.snapshotHash,
    },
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
            description: "Inspect a fixture",
            inputSchema: {
              additionalProperties: false,
              properties: {
                value: {
                  items: false,
                  prefixItems: [{ type: "string" }],
                  type: "array",
                },
              },
              required: ["value"],
              type: "object",
            },
            name: "inspect",
          },
          {
            inputSchema: {
              $schema: "https://json-schema.org/draft/2020-12/schema",
              additionalProperties: false,
              properties: {
                value: {
                  items: false,
                  prefixItems: [{ type: "string" }],
                  type: "array",
                },
              },
              required: ["value"],
              type: "object",
            },
            name: "modern",
          },
          {
            inputSchema: {
              $schema: "http://json-schema.org/draft-07/schema#",
              additionalProperties: false,
              properties: { count: { type: "integer" } },
              required: ["count"],
              type: "object",
            },
            name: "legacy",
          },
        ],
      },
    ],
  });
}

async function prepareTools(
  harness: TestAppHarness,
  fixture: ToolFixture,
  policy: {
    permissionEscalation: "ask" | "deny" | null;
    permissionMode: "auto" | "full";
  },
) {
  await configureFixture(harness);
  const calls: unknown[] = [];
  registerHostRpcResponder(harness, {
    hostId: fixture.hostId,
    sessionId: fixture.hostSessionId,
    handle(request) {
      switch (request.command.type) {
        case "mcp.session.prepare":
          return {
            ok: true,
            result: {
              session: sessionFor({ command: request.command }),
              status: "ready",
            },
          };
        case "mcp.session.recover":
          return {
            ok: true,
            result: {
              session: {
                binding: request.command.binding,
                catalogs: sessionFor({
                  command: {
                    preparationId: request.command.binding.sessionId,
                    snapshotHash: request.command.binding.snapshotHash,
                  },
                }).catalogs,
              },
            },
          };
        case "mcp.tools.call":
          calls.push(request.command);
          return {
            ok: true,
            result: { content: [{ text: "done", type: "text" }] },
          };
        case "mcp.session.dispose":
          return { ok: true, result: { disposed: true } };
        default:
          throw new Error(`Unexpected MCP command ${request.command.type}`);
      }
    },
  });
  const prepared = await harness.deps.mcpSessions.prepare(harness.deps, {
    contributedEnv: [],
    environmentId: fixture.environmentId,
    hostId: fixture.hostId,
    policy,
    threadId: fixture.threadId,
    workspacePath: fixture.workspacePath,
  });
  if (prepared.status !== "ready") throw new Error("Expected an MCP session");
  await harness.deps.mcpSessions.activate(
    harness.deps,
    prepared.session.binding,
  );
  const dynamicTools = harness.deps.mcpSessions.dynamicTools(
    prepared.session.binding,
  );
  if (dynamicTools === null) throw new Error("Expected MCP dynamic tools");
  return { calls, dynamicTools, prepared };
}

describe("MCP tools", () => {
  it("maps dynamic names to their exact server tool targets", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedToolFixture(harness);
      const { calls, dynamicTools, prepared } = await prepareTools(
        harness,
        fixture,
        { permissionEscalation: "ask", permissionMode: "full" },
      );
      const inspect = dynamicTools.find((tool) => tool.name.includes("mcp_"));
      if (inspect === undefined)
        throw new Error("Expected an MCP dynamic tool");
      const argumentsBefore = { value: ["literal"] };

      await expect(
        harness.deps.mcpTools.invoke(
          harness.deps,
          {
            arguments: argumentsBefore,
            binding: prepared.session.binding,
            callId: "mcp-call-exact-target",
            environmentId: fixture.environmentId,
            hostId: fixture.hostId,
            policy: { permissionEscalation: "ask", permissionMode: "full" },
            threadId: fixture.threadId,
            toolName: inspect.name,
            turnId: "turn-mcp-tools",
            workspacePath: fixture.workspacePath,
          },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({
        mcpResult: { content: [{ text: "done" }] },
        success: true,
      });

      expect(argumentsBefore).toEqual({ value: ["literal"] });
      expect(calls).toEqual([
        expect.objectContaining({
          arguments: { value: ["literal"] },
          serverName: "fixture",
          toolName: "inspect",
        }),
      ]);
    });
  });

  it("rejects duplicate dynamically generated tool names", () => {
    const catalog = new McpToolCatalog();

    expect(() =>
      catalog.register({
        binding: { sessionId: "session", snapshotHash: "snapshot" },
        catalogs: [
          {
            capabilities: {},
            prompts: [],
            protocolVersion: "2025-11-25",
            resources: [],
            resourceTemplates: [],
            serverName: "fixture",
            tools: [
              { inputSchema: { type: "object" }, name: "same" },
              { inputSchema: { type: "object" }, name: "same" },
            ],
          },
        ],
      }),
    ).toThrow("MCP tool names conflict");
  });

  it("validates 2020-12 and draft-07 tool inputs without rewriting them", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedToolFixture(harness);
      const { calls, dynamicTools, prepared } = await prepareTools(
        harness,
        fixture,
        { permissionEscalation: "ask", permissionMode: "full" },
      );
      const modernTool = dynamicTools.find((tool) =>
        harness.deps.mcpSessions
          .toolTarget(prepared.session.binding, tool.name)
          ?.tool.name.endsWith("modern"),
      );
      const legacyTool = dynamicTools.find((tool) =>
        harness.deps.mcpSessions
          .toolTarget(prepared.session.binding, tool.name)
          ?.tool.name.endsWith("legacy"),
      );
      if (modernTool === undefined || legacyTool === undefined) {
        throw new Error("Expected MCP schema tools");
      }
      const modernArguments = { value: ["one"] };

      await harness.deps.mcpTools.invoke(
        harness.deps,
        {
          arguments: modernArguments,
          binding: prepared.session.binding,
          callId: "mcp-call-modern",
          environmentId: fixture.environmentId,
          hostId: fixture.hostId,
          policy: { permissionEscalation: "ask", permissionMode: "full" },
          threadId: fixture.threadId,
          toolName: modernTool.name,
          turnId: "turn-mcp-modern",
          workspacePath: fixture.workspacePath,
        },
        new AbortController().signal,
      );
      await harness.deps.mcpTools.invoke(
        harness.deps,
        {
          arguments: { count: 1 },
          binding: prepared.session.binding,
          callId: "mcp-call-legacy",
          environmentId: fixture.environmentId,
          hostId: fixture.hostId,
          policy: { permissionEscalation: "ask", permissionMode: "full" },
          threadId: fixture.threadId,
          toolName: legacyTool.name,
          turnId: "turn-mcp-legacy",
          workspacePath: fixture.workspacePath,
        },
        new AbortController().signal,
      );
      await expect(
        harness.deps.mcpTools.invoke(
          harness.deps,
          {
            arguments: { value: ["one", "two"] },
            binding: prepared.session.binding,
            callId: "mcp-call-modern-invalid",
            environmentId: fixture.environmentId,
            hostId: fixture.hostId,
            policy: { permissionEscalation: "ask", permissionMode: "full" },
            threadId: fixture.threadId,
            toolName: modernTool.name,
            turnId: "turn-mcp-modern-invalid",
            workspacePath: fixture.workspacePath,
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ body: { code: "mcp_tool_arguments_invalid" } });

      expect(modernArguments).toEqual({ value: ["one"] });
      expect(calls).toHaveLength(2);
    });
  });

  it("rejects malformed arguments before requesting an approval", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedToolFixture(harness);
      const { calls, dynamicTools, prepared } = await prepareTools(
        harness,
        fixture,
        { permissionEscalation: "ask", permissionMode: "auto" },
      );
      const inspect = dynamicTools[0];
      if (inspect === undefined)
        throw new Error("Expected an MCP dynamic tool");

      await expect(
        harness.deps.mcpTools.invoke(
          harness.deps,
          {
            arguments: Object.create({ value: ["inherited"] }),
            binding: prepared.session.binding,
            callId: "mcp-call-inherited",
            environmentId: fixture.environmentId,
            hostId: fixture.hostId,
            policy: { permissionEscalation: "ask", permissionMode: "auto" },
            threadId: fixture.threadId,
            toolName: inspect.name,
            turnId: "turn-mcp-inherited",
            workspacePath: fixture.workspacePath,
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({
        body: { code: "mcp_tool_arguments_invalid" },
      });
      expect(calls).toEqual([]);
      expect(
        listPendingInteractionsByThread(harness.db, {
          threadId: fixture.threadId,
        }),
      ).toEqual([]);
    });
  });

  it("uses a session grant for the same discovered definition", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedToolFixture(harness);
      const { calls, dynamicTools, prepared } = await prepareTools(
        harness,
        fixture,
        { permissionEscalation: "deny", permissionMode: "auto" },
      );
      const inspect = dynamicTools[0];
      if (inspect === undefined)
        throw new Error("Expected an MCP dynamic tool");
      harness.deps.mcpSessions.grant(
        prepared.session.binding,
        "fixture",
        "inspect",
      );

      await harness.deps.mcpTools.invoke(
        harness.deps,
        {
          arguments: { value: ["granted"] },
          binding: prepared.session.binding,
          callId: "mcp-call-granted",
          environmentId: fixture.environmentId,
          hostId: fixture.hostId,
          policy: { permissionEscalation: "deny", permissionMode: "auto" },
          threadId: fixture.threadId,
          toolName: inspect.name,
          turnId: "turn-mcp-granted",
          workspacePath: fixture.workspacePath,
        },
        new AbortController().signal,
      );

      expect(calls).toHaveLength(1);
    });
  });

  it("uses the current turn policy instead of the policy captured at construction", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedToolFixture(harness);
      const { calls, dynamicTools, prepared } = await prepareTools(
        harness,
        fixture,
        { permissionEscalation: null, permissionMode: "full" },
      );
      const inspect = dynamicTools[0];
      if (inspect === undefined)
        throw new Error("Expected an MCP dynamic tool");

      await expect(
        harness.deps.mcpTools.invoke(
          harness.deps,
          {
            arguments: { value: ["literal"] },
            binding: prepared.session.binding,
            callId: "mcp-call-current-policy",
            environmentId: fixture.environmentId,
            hostId: fixture.hostId,
            policy: { permissionEscalation: "deny", permissionMode: "auto" },
            threadId: fixture.threadId,
            toolName: inspect.name,
            turnId: "turn-mcp-current-policy",
            workspacePath: fixture.workspacePath,
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ body: { code: "mcp_tool_denied" } });
      expect(calls).toEqual([]);
      expect(
        listPendingInteractionsByThread(harness.db, {
          threadId: fixture.threadId,
        }),
      ).toEqual([]);
    });
  });

  it("denies an automation turn after a user-authorized session", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedToolFixture(harness);
      const { calls, dynamicTools, prepared } = await prepareTools(
        harness,
        fixture,
        { permissionEscalation: "ask", permissionMode: "auto" },
      );
      const inspect = dynamicTools[0];
      if (inspect === undefined)
        throw new Error("Expected an MCP dynamic tool");

      await expect(
        harness.deps.mcpTools.invoke(
          harness.deps,
          {
            arguments: { value: ["literal"] },
            binding: prepared.session.binding,
            callId: "mcp-call-automation-policy",
            environmentId: fixture.environmentId,
            hostId: fixture.hostId,
            policy: { permissionEscalation: "deny", permissionMode: "auto" },
            threadId: fixture.threadId,
            toolName: inspect.name,
            turnId: "turn-mcp-automation-policy",
            workspacePath: fixture.workspacePath,
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ body: { code: "mcp_tool_denied" } });
      expect(calls).toEqual([]);
      expect(
        listPendingInteractionsByThread(harness.db, {
          threadId: fixture.threadId,
        }),
      ).toEqual([]);
    });
  });
});
