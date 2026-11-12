import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  mcpGetPromptResultSchema,
  mcpPrepareResultSchema,
  mcpReadResourceResultSchema,
} from "@bb/domain";
import {
  mcpPromptsListResultSchema,
  mcpResourcesListResultSchema,
} from "@bb/host-daemon-contract";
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

interface ContextFixture {
  environmentId: string;
  hostId: string;
  hostSessionId: string;
  threadId: string;
  workspacePath: string;
}

function seedContextFixture(harness: TestAppHarness): ContextFixture {
  const { host, session } = seedHostSession(harness.deps, {
    id: "mcp-context-host",
  });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: "/tmp/mcp-context",
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    path: "/tmp/mcp-context",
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

function catalog() {
  return {
    capabilities: {},
    prompts: [
      {
        arguments: [{ name: "topic", required: true }],
        description: "Review a topic",
        name: "review",
        title: "Review",
      },
    ],
    protocolVersion: "2025-11-25",
    resources: [
      {
        annotations: { audience: ["assistant"] },
        name: "readme",
        uri: "fixture://readme",
      },
    ],
    resourceTemplates: [
      {
        name: "file",
        uriTemplate: "fixture://files/{name}",
      },
    ],
    serverName: "fixture",
    tools: [],
  };
}

async function prepareContext(
  harness: TestAppHarness,
  fixture: ContextFixture,
) {
  await configureFixture(harness);
  const reads: string[] = [];
  const promptArguments: Record<string, string>[] = [];
  registerHostRpcResponder(harness, {
    hostId: fixture.hostId,
    sessionId: fixture.hostSessionId,
    handle(request) {
      switch (request.command.type) {
        case "mcp.session.prepare":
          return {
            ok: true,
            result: mcpPrepareResultSchema.parse({
              session: {
                binding: {
                  sessionId: request.command.preparationId,
                  snapshotHash: request.command.snapshotHash,
                },
                catalogs: [catalog()],
              },
              status: "ready",
            }),
          };
        case "mcp.resources.list":
          return {
            ok: true,
            result: mcpResourcesListResultSchema.parse({
              resources: catalog().resources,
              resourceTemplates: catalog().resourceTemplates,
            }),
          };
        case "mcp.prompts.list":
          return {
            ok: true,
            result: mcpPromptsListResultSchema.parse({
              prompts: catalog().prompts,
            }),
          };
        case "mcp.resources.read":
          reads.push(request.command.uri);
          return {
            ok: true,
            result: mcpReadResourceResultSchema.parse({
              _meta: { request: "binary" },
              contents: [
                {
                  _meta: { binary: true },
                  blob: "AQID",
                  mimeType: "application/octet-stream",
                  uri: request.command.uri,
                },
              ],
            }),
          };
        case "mcp.prompts.get":
          promptArguments.push(request.command.arguments);
          return {
            ok: true,
            result: mcpGetPromptResultSchema.parse({
              _meta: { order: "preserved" },
              messages: [
                {
                  content: {
                    _meta: { position: 1 },
                    text: "first",
                    type: "text",
                  },
                  role: "user",
                },
                {
                  content: {
                    data: "AQID",
                    mimeType: "image/png",
                    type: "image",
                  },
                  role: "assistant",
                },
              ],
            }),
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
    policy: { permissionEscalation: "ask", permissionMode: "auto" },
    threadId: fixture.threadId,
    workspacePath: fixture.workspacePath,
  });
  if (prepared.status !== "ready") throw new Error("Expected an MCP session");
  await harness.deps.mcpSessions.activate(
    harness.deps,
    prepared.session.binding,
  );
  return { prepared, promptArguments, reads };
}

describe("MCP context", () => {
  it("expands only the declared resource template variables and retains binary results", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedContextFixture(harness);
      const { prepared, reads } = await prepareContext(harness, fixture);

      const catalog = await harness.deps.mcpContext.resources(
        harness.deps,
        {
          sessionId: prepared.session.binding.sessionId,
          threadId: fixture.threadId,
        },
        new AbortController().signal,
      );
      expect(catalog.resourceTemplates).toEqual([
        expect.objectContaining({
          uriTemplate: "fixture://files/{name}",
          variables: ["name"],
        }),
      ]);

      const snapshot = await harness.deps.mcpContext.readResource(
        harness.deps,
        {
          serverName: "fixture",
          sessionId: prepared.session.binding.sessionId,
          threadId: fixture.threadId,
          uriTemplate: "fixture://files/{name}",
          variables: { name: "notes" },
        },
        new AbortController().signal,
      );

      expect(reads).toEqual(["fixture://files/notes"]);
      expect(snapshot).toMatchObject({
        kind: "resource",
        requestedUri: "fixture://files/notes",
        result: {
          _meta: { request: "binary" },
          contents: [
            expect.objectContaining({
              blob: "AQID",
              mimeType: "application/octet-stream",
            }),
          ],
        },
      });
      await expect(
        harness.deps.mcpContext.readResource(
          harness.deps,
          {
            serverName: "fixture",
            sessionId: prepared.session.binding.sessionId,
            threadId: fixture.threadId,
            uriTemplate: "fixture://files/{name}",
            variables: { extra: "no", name: "notes" },
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ body: { code: "mcp_resource_unavailable" } });
    });
  });

  it("preserves ordered prompt roles, metadata, and literal argument values", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedContextFixture(harness);
      const { prepared, promptArguments } = await prepareContext(
        harness,
        fixture,
      );
      const argumentsForPrompt = JSON.parse(
        '{"topic":"  literal  ","constructor":"value","__proto__":"literal"}',
      );

      const catalog = await harness.deps.mcpContext.prompts(
        harness.deps,
        {
          sessionId: prepared.session.binding.sessionId,
          threadId: fixture.threadId,
        },
        new AbortController().signal,
      );
      expect(catalog.prompts).toEqual([
        expect.objectContaining({ commandName: "mcp/fixture/review" }),
      ]);
      const snapshot = await harness.deps.mcpContext.resolvePrompt(
        harness.deps,
        {
          arguments: argumentsForPrompt,
          name: "review",
          serverName: "fixture",
          sessionId: prepared.session.binding.sessionId,
          threadId: fixture.threadId,
        },
        new AbortController().signal,
      );

      expect(promptArguments).toEqual([argumentsForPrompt]);
      expect(snapshot).toMatchObject({
        arguments: argumentsForPrompt,
        kind: "prompt",
        result: { _meta: { order: "preserved" } },
      });
      if (snapshot.kind === "prompt") {
        expect(snapshot.result.messages.map((message) => message.role)).toEqual(
          ["user", "assistant"],
        );
        expect(snapshot.result.messages[1]).toMatchObject({
          content: { data: "AQID", mimeType: "image/png", type: "image" },
        });
      }
      expect(Object.hasOwn(argumentsForPrompt, "__proto__")).toBe(true);
    });
  });
});
