import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mcpPrepareResultSchema } from "@bb/domain";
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

interface SessionFixture {
  environmentId: string;
  hostId: string;
  sessionId: string;
  threadId: string;
  workspacePath: string;
}

async function writeMcpConfig(
  harness: TestAppHarness,
  mcpServers: Record<string, unknown>,
): Promise<void> {
  await writeFile(
    join(harness.config.dataDir, "mcp.json"),
    JSON.stringify({ mcpServers }),
  );
}

function seedSessionFixture(harness: TestAppHarness): SessionFixture {
  const { host, session } = seedHostSession(harness.deps, {
    id: "mcp-session-host",
  });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: "/tmp/mcp-session",
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    path: "/tmp/mcp-session",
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
    sessionId: session.id,
    threadId: thread.id,
    workspacePath: environment.path ?? "",
  };
}

function prepareArgs(fixture: SessionFixture) {
  return {
    contributedEnv: [],
    environmentId: fixture.environmentId,
    hostId: fixture.hostId,
    policy: {
      permissionEscalation: "ask" as const,
      permissionMode: "auto" as const,
    },
    threadId: fixture.threadId,
    workspacePath: fixture.workspacePath,
  };
}

describe("MCP sessions", () => {
  it("reuses an active snapshot without another host preparation", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedSessionFixture(harness);
      await writeMcpConfig(harness, {
        fixture: { type: "http", url: "https://mcp.example.test" },
      });
      let prepares = 0;
      registerHostRpcResponder(harness, {
        hostId: fixture.hostId,
        sessionId: fixture.sessionId,
        handle(request) {
          if (request.command.type === "mcp.session.prepare") {
            prepares += 1;
            return {
              ok: true,
              result: mcpPrepareResultSchema.parse({
                session: {
                  binding: {
                    sessionId: request.command.preparationId,
                    snapshotHash: request.command.snapshotHash,
                  },
                  catalogs: [],
                },
                status: "ready",
              }),
            };
          }
          if (request.command.type === "mcp.session.dispose") {
            return { ok: true, result: { disposed: true } };
          }
          throw new Error(`Unexpected MCP command ${request.command.type}`);
        },
      });

      const first = await harness.deps.mcpSessions.prepare(
        harness.deps,
        prepareArgs(fixture),
      );
      if (first.status !== "ready") throw new Error("Expected an MCP session");
      await harness.deps.mcpSessions.activate(
        harness.deps,
        first.session.binding,
      );
      const second = await harness.deps.mcpSessions.prepare(
        harness.deps,
        prepareArgs(fixture),
      );

      expect(second).toEqual(first);
      expect(prepares).toBe(1);
    });
  });

  it("returns a cached session only for a matching scope", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedSessionFixture(harness);
      await writeMcpConfig(harness, {
        fixture: { type: "http", url: "https://mcp.example.test" },
      });
      registerHostRpcResponder(harness, {
        hostId: fixture.hostId,
        sessionId: fixture.sessionId,
        handle(request) {
          if (request.command.type === "mcp.session.prepare") {
            return {
              ok: true,
              result: mcpPrepareResultSchema.parse({
                session: {
                  binding: {
                    sessionId: request.command.preparationId,
                    snapshotHash: request.command.snapshotHash,
                  },
                  catalogs: [],
                },
                status: "ready",
              }),
            };
          }
          if (request.command.type === "mcp.session.dispose") {
            return { ok: true, result: { disposed: true } };
          }
          throw new Error(`Unexpected MCP command ${request.command.type}`);
        },
      });
      const scope = {
        environmentId: fixture.environmentId,
        hostId: fixture.hostId,
        threadId: fixture.threadId,
        workspacePath: fixture.workspacePath,
      };

      const candidate = await harness.deps.mcpSessions.prepare(
        harness.deps,
        prepareArgs(fixture),
      );
      if (candidate.status !== "ready") {
        throw new Error("Expected an MCP session");
      }
      expect(harness.deps.mcpSessions.currentForScope(scope)).toEqual(
        candidate.session,
      );
      expect(
        harness.deps.mcpSessions.currentForScope({
          ...scope,
          workspacePath: "/tmp/mcp-session-other",
        }),
      ).toBeNull();

      await harness.deps.mcpSessions.activate(
        harness.deps,
        candidate.session.binding,
      );
      expect(harness.deps.mcpSessions.currentForScope(scope)).toEqual(
        candidate.session,
      );
      expect(
        harness.deps.mcpSessions.currentForScope({
          ...scope,
          workspacePath: "/tmp/mcp-session-other",
        }),
      ).toBeNull();
      expect(
        harness.deps.mcpSessions.currentForScope({
          ...scope,
          environmentId: "other-environment",
        }),
      ).toBeNull();
      expect(
        harness.deps.mcpSessions.currentForScope({
          ...scope,
          hostId: "other-host",
        }),
      ).toBeNull();
    });
  });

  it("keeps the active session until a replacement candidate is accepted", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedSessionFixture(harness);
      await writeMcpConfig(harness, {
        fixture: { type: "http", url: "https://mcp.example.test/one" },
      });
      const disposed: string[] = [];
      registerHostRpcResponder(harness, {
        hostId: fixture.hostId,
        sessionId: fixture.sessionId,
        handle(request) {
          if (request.command.type === "mcp.session.prepare") {
            return {
              ok: true,
              result: mcpPrepareResultSchema.parse({
                session: {
                  binding: {
                    sessionId: request.command.preparationId,
                    snapshotHash: request.command.snapshotHash,
                  },
                  catalogs: [],
                },
                status: "ready",
              }),
            };
          }
          if (request.command.type === "mcp.session.dispose") {
            disposed.push(request.command.binding.sessionId);
            return { ok: true, result: { disposed: true } };
          }
          throw new Error(`Unexpected MCP command ${request.command.type}`);
        },
      });
      const first = await harness.deps.mcpSessions.prepare(
        harness.deps,
        prepareArgs(fixture),
      );
      if (first.status !== "ready") throw new Error("Expected an MCP session");
      await harness.deps.mcpSessions.activate(
        harness.deps,
        first.session.binding,
      );
      await writeMcpConfig(harness, {
        fixture: { type: "http", url: "https://mcp.example.test/two" },
      });

      const replacement = await harness.deps.mcpSessions.prepare(
        harness.deps,
        prepareArgs(fixture),
      );
      if (replacement.status !== "ready") {
        throw new Error("Expected an MCP replacement session");
      }
      expect(harness.deps.mcpSessions.active(fixture.threadId)).toEqual(
        first.session,
      );
      expect(disposed).toEqual([]);

      await harness.deps.mcpSessions.activate(
        harness.deps,
        replacement.session.binding,
      );
      expect(harness.deps.mcpSessions.active(fixture.threadId)).toEqual(
        replacement.session,
      );
      expect(disposed).toEqual([first.session.binding.sessionId]);
    });
  });

  it("keeps an active session when replacement preparation fails", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedSessionFixture(harness);
      await writeMcpConfig(harness, {
        fixture: { type: "http", url: "https://mcp.example.test/one" },
      });
      let failPreparation = false;
      registerHostRpcResponder(harness, {
        hostId: fixture.hostId,
        sessionId: fixture.sessionId,
        handle(request) {
          if (request.command.type === "mcp.session.prepare") {
            if (failPreparation) {
              return {
                ok: false,
                errorCode: "mcp_prepare_failed",
                errorMessage: "fixture failure",
              };
            }
            return {
              ok: true,
              result: mcpPrepareResultSchema.parse({
                session: {
                  binding: {
                    sessionId: request.command.preparationId,
                    snapshotHash: request.command.snapshotHash,
                  },
                  catalogs: [],
                },
                status: "ready",
              }),
            };
          }
          if (request.command.type === "mcp.session.dispose") {
            return { ok: true, result: { disposed: true } };
          }
          throw new Error(`Unexpected MCP command ${request.command.type}`);
        },
      });
      const active = await harness.deps.mcpSessions.prepare(
        harness.deps,
        prepareArgs(fixture),
      );
      if (active.status !== "ready") throw new Error("Expected an MCP session");
      await harness.deps.mcpSessions.activate(
        harness.deps,
        active.session.binding,
      );
      await writeMcpConfig(harness, {
        fixture: { type: "http", url: "https://mcp.example.test/two" },
      });
      failPreparation = true;

      await expect(
        harness.deps.mcpSessions.prepare(harness.deps, prepareArgs(fixture)),
      ).rejects.toMatchObject({ body: { code: "mcp_prepare_failed" } });
      expect(harness.deps.mcpSessions.active(fixture.threadId)).toEqual(
        active.session,
      );
    });
  });

  it("recovers only the active binding with its exact scope", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedSessionFixture(harness);
      await writeMcpConfig(harness, {
        fixture: { type: "http", url: "https://mcp.example.test" },
      });
      const recoveryScopes: unknown[] = [];
      registerHostRpcResponder(harness, {
        hostId: fixture.hostId,
        sessionId: fixture.sessionId,
        handle(request) {
          if (request.command.type === "mcp.session.prepare") {
            return {
              ok: true,
              result: mcpPrepareResultSchema.parse({
                session: {
                  binding: {
                    sessionId: request.command.preparationId,
                    snapshotHash: request.command.snapshotHash,
                  },
                  catalogs: [],
                },
                status: "ready",
              }),
            };
          }
          if (request.command.type === "mcp.session.recover") {
            recoveryScopes.push(request.command.scope);
            return {
              ok: true,
              result: {
                session: {
                  binding: request.command.binding,
                  catalogs: [],
                },
              },
            };
          }
          if (request.command.type === "mcp.session.dispose") {
            return { ok: true, result: { disposed: true } };
          }
          throw new Error(`Unexpected MCP command ${request.command.type}`);
        },
      });
      const prepared = await harness.deps.mcpSessions.prepare(
        harness.deps,
        prepareArgs(fixture),
      );
      if (prepared.status !== "ready")
        throw new Error("Expected an MCP session");
      await harness.deps.mcpSessions.activate(
        harness.deps,
        prepared.session.binding,
      );

      await expect(
        harness.deps.mcpSessions.recover(harness.deps, {
          binding: prepared.session.binding,
          threadId: fixture.threadId,
        }),
      ).resolves.toEqual(prepared.session);
      expect(recoveryScopes).toEqual([
        {
          environmentId: fixture.environmentId,
          hostId: fixture.hostId,
          serverInstanceScope: harness.deps.machineAuth.serverInstanceScope,
          threadId: fixture.threadId,
          workspacePath: fixture.workspacePath,
        },
      ]);
      await expect(
        harness.deps.mcpSessions.recover(harness.deps, {
          binding: { ...prepared.session.binding, snapshotHash: "wrong" },
          threadId: fixture.threadId,
        }),
      ).resolves.toBeNull();
    });
  });

  it("reconciles an empty configuration with the host before returning empty", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedSessionFixture(harness);
      await writeMcpConfig(harness, {});
      const operations: string[] = [];
      registerHostRpcResponder(harness, {
        hostId: fixture.hostId,
        sessionId: fixture.sessionId,
        handle(request) {
          operations.push(request.command.type);
          if (request.command.type === "mcp.session.prepare") {
            return {
              ok: true,
              result: {
                session: {
                  binding: {
                    sessionId: request.command.preparationId,
                    snapshotHash: request.command.snapshotHash,
                  },
                  catalogs: [],
                },
                status: "ready",
              },
            };
          }
          if (request.command.type === "mcp.session.dispose") {
            return { ok: true, result: { disposed: true } };
          }
          throw new Error(`Unexpected MCP command ${request.command.type}`);
        },
      });

      await expect(
        harness.deps.mcpSessions.prepare(harness.deps, prepareArgs(fixture)),
      ).resolves.toEqual({ status: "empty" });
      expect(operations).toEqual([
        "mcp.session.prepare",
        "mcp.session.dispose",
      ]);
      expect(harness.deps.mcpSessions.current(fixture.threadId)).toBeNull();
    });
  });

  it("rejects an unsupported tool schema before retaining a candidate", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedSessionFixture(harness);
      await writeMcpConfig(harness, {
        fixture: { type: "http", url: "https://mcp.example.test" },
      });
      const disposed: string[] = [];
      registerHostRpcResponder(harness, {
        hostId: fixture.hostId,
        sessionId: fixture.sessionId,
        handle(request) {
          if (request.command.type === "mcp.session.prepare") {
            return {
              ok: true,
              result: mcpPrepareResultSchema.parse({
                session: {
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
                          inputSchema: {
                            properties: {
                              value: {
                                minimum: "not-a-number",
                                type: "number",
                              },
                            },
                            type: "object",
                          },
                          name: "invalid",
                        },
                      ],
                    },
                  ],
                },
                status: "ready",
              }),
            };
          }
          if (request.command.type === "mcp.session.dispose") {
            disposed.push(request.command.binding.sessionId);
            return { ok: true, result: { disposed: true } };
          }
          throw new Error(`Unexpected MCP command ${request.command.type}`);
        },
      });

      await expect(
        harness.deps.mcpSessions.prepare(harness.deps, prepareArgs(fixture)),
      ).rejects.toMatchObject({
        body: { code: "mcp_tool_schema_invalid" },
      });
      expect(harness.deps.mcpSessions.current(fixture.threadId)).toBeNull();
      expect(disposed).toHaveLength(1);
    });
  });

  it("keeps an active session when recovered catalog registration fails", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedSessionFixture(harness);
      await writeMcpConfig(harness, {
        fixture: { type: "http", url: "https://mcp.example.test" },
      });
      const recoveredBinding = {
        sessionId: "recovered-session",
        snapshotHash: "recovered-snapshot",
      };
      registerHostRpcResponder(harness, {
        hostId: fixture.hostId,
        sessionId: fixture.sessionId,
        handle(request) {
          if (request.command.type === "mcp.session.prepare") {
            return {
              ok: true,
              result: mcpPrepareResultSchema.parse({
                session: {
                  binding: {
                    sessionId: request.command.preparationId,
                    snapshotHash: request.command.snapshotHash,
                  },
                  catalogs: [],
                },
                status: "ready",
              }),
            };
          }
          if (request.command.type === "mcp.session.recover") {
            return {
              ok: true,
              result: {
                session: {
                  binding: recoveredBinding,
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
                            properties: {
                              value: {
                                minimum: "not-a-number",
                                type: "number",
                              },
                            },
                            type: "object",
                          },
                          name: "invalid",
                        },
                      ],
                    },
                  ],
                },
              },
            };
          }
          if (request.command.type === "mcp.session.dispose") {
            return { ok: true, result: { disposed: true } };
          }
          throw new Error(`Unexpected MCP command ${request.command.type}`);
        },
      });
      const active = await harness.deps.mcpSessions.prepare(
        harness.deps,
        prepareArgs(fixture),
      );
      if (active.status !== "ready") throw new Error("Expected an MCP session");
      await harness.deps.mcpSessions.activate(
        harness.deps,
        active.session.binding,
      );

      await expect(
        harness.deps.mcpSessions.recoverBound(harness.deps, {
          binding: recoveredBinding,
          environmentId: fixture.environmentId,
          hostId: fixture.hostId,
          policy: {
            permissionEscalation: "ask",
            permissionMode: "auto",
          },
          threadId: fixture.threadId,
          workspacePath: fixture.workspacePath,
        }),
      ).rejects.toMatchObject({
        body: { code: "mcp_tool_schema_invalid" },
      });
      expect(harness.deps.mcpSessions.active(fixture.threadId)).toEqual(
        active.session,
      );
    });
  });
});
