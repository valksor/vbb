import { describe, expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readJson } from "../helpers/json.js";
import { registerHostRpcResponder } from "../helpers/host-rpc.js";
import { listQueuedThreadCommands } from "../helpers/commands.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

describe("thread MCP routes", () => {
  it.each([false, true])(
    "recovers stale MCP prompts during a head-state request, stale twice: %s",
    async (staleTwice) => {
      await withTestHarness(async (harness) => {
        const { host, session } = seedHostSession(harness.deps, {
          id: "mcp-stale-head-host",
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
        await writeFile(
          join(harness.config.dataDir, "mcp.json"),
          JSON.stringify({
            mcpServers: {
              fixture: { type: "http", url: "https://mcp.example.test" },
            },
          }),
        );
        let preparations = 0;
        registerHostRpcResponder(harness, {
          hostId: host.id,
          sessionId: session.id,
          handle(request) {
            switch (request.command.type) {
              case "mcp.session.prepare":
                preparations += 1;
                return {
                  ok: true,
                  result: {
                    status: "ready",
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
                          tools: [],
                        },
                      ],
                    },
                  },
                };
              case "mcp.prompts.list":
                return preparations === 1 || staleTwice
                  ? {
                      ok: false,
                      errorCode: "mcp_session_stale",
                      errorMessage: "stale fixture",
                    }
                  : {
                      ok: true,
                      result: { prompts: [{ name: "replacement" }] },
                    };
              default:
                throw new Error(
                  `Unexpected MCP command ${request.command.type}`,
                );
            }
          },
        });
        const response = await harness.app.request(
          `/api/v1/threads/${thread.id}/head-state`,
        );
        expect(response.status).toBe(200);
        await expect(readJson(response)).resolves.toMatchObject(
          staleTwice
            ? {
                mcp: { error: { code: "mcp_preparation_failed" }, prompts: [] },
              }
            : { mcp: { prompts: [{ name: "replacement" }] } },
        );
        expect(preparations).toBe(2);
        if (staleTwice)
          expect(harness.deps.mcpSessions.current(thread.id)).toBeNull();
      });
    },
  );

  it("does not notify on repeated empty-config head reads", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "mcp-empty-head-host",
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
      const notifications: string[][] = [];
      const stop = harness.hub.onChangedMessage((message) => {
        if (message.entity === "thread" && message.id === thread.id) {
          notifications.push([...message.changes]);
        }
      });
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle(request) {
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
      try {
        const first = await harness.app.request(
          `/api/v1/threads/${thread.id}/head-state`,
        );
        const second = await harness.app.request(
          `/api/v1/threads/${thread.id}/head-state`,
        );
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(notifications).toEqual([]);
      } finally {
        stop();
      }
    });
  });

  it("discovers and reads a resource-only server before provider construction", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "mcp-pre-turn-resource-host",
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
      await writeFile(
        join(harness.config.dataDir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            fixture: { type: "http", url: "https://mcp.example.test" },
          },
        }),
      );
      let preparations = 0;
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle(request) {
          switch (request.command.type) {
            case "mcp.session.prepare":
              preparations += 1;
              return {
                ok: true,
                result: {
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
                        resources: [
                          { name: "readme", uri: "fixture://readme" },
                        ],
                        resourceTemplates: [],
                        serverName: "fixture",
                        tools: [],
                      },
                    ],
                  },
                  status: "ready",
                },
              };
            case "mcp.resources.list":
              return {
                ok: true,
                result: {
                  resources: [{ name: "readme", uri: "fixture://readme" }],
                  resourceTemplates: [],
                },
              };
            case "mcp.resources.read":
              return {
                ok: true,
                result: {
                  contents: [
                    {
                      text: "resource contents",
                      uri: request.command.uri,
                    },
                  ],
                },
              };
            case "mcp.prompts.list":
              return { ok: true, result: { prompts: [] } };
            default:
              throw new Error(`Unexpected MCP command ${request.command.type}`);
          }
        },
      });

      const listed = await harness.app.request(
        `/api/v1/threads/${thread.id}/mcp/resources`,
      );
      expect(listed.status).toBe(200);
      const catalog = await readJson(listed);
      expect(catalog).toMatchObject({
        resources: [expect.objectContaining({ uri: "fixture://readme" })],
      });
      if (
        typeof catalog !== "object" ||
        catalog === null ||
        !("sessionId" in catalog) ||
        typeof catalog.sessionId !== "string"
      ) {
        throw new Error("Expected MCP resource catalog");
      }
      const sessionId = catalog.sessionId;
      if (typeof sessionId !== "string")
        throw new Error("Expected MCP session");
      const read = await harness.app.request(
        `/api/v1/threads/${thread.id}/mcp/resources/read`,
        {
          body: JSON.stringify({
            serverName: "fixture",
            sessionId,
            uri: "fixture://readme",
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        },
      );
      expect(read.status).toBe(200);
      await expect(readJson(read)).resolves.toMatchObject({
        kind: "resource",
        result: { contents: [{ text: "resource contents" }] },
      });
      const relisted = await harness.app.request(
        `/api/v1/threads/${thread.id}/mcp/resources`,
      );
      expect(relisted.status).toBe(200);
      expect(preparations).toBe(1);
      const notifications: string[][] = [];
      const stop = harness.hub.onChangedMessage((message) => {
        if (message.entity === "thread" && message.id === thread.id) {
          notifications.push([...message.changes]);
        }
      });
      try {
        const firstHead = await harness.app.request(
          `/api/v1/threads/${thread.id}/head-state`,
        );
        const secondHead = await harness.app.request(
          `/api/v1/threads/${thread.id}/head-state`,
        );
        expect(firstHead.status).toBe(200);
        expect(secondHead.status).toBe(200);
        expect(notifications).toEqual([]);
      } finally {
        stop();
      }
      expect(
        listQueuedThreadCommands(harness, "thread.start", thread.id),
      ).toEqual([]);
      expect(
        listQueuedThreadCommands(harness, "turn.submit", thread.id),
      ).toEqual([]);
    });
  });

  it("reprepares an expired preview only after a stale catalog validation", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "mcp-expired-preview-host",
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
      await writeFile(
        join(harness.config.dataDir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            fixture: { type: "http", url: "https://mcp.example.test" },
          },
        }),
      );
      let preparations = 0;
      let resourceLists = 0;
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle(request) {
          switch (request.command.type) {
            case "mcp.session.prepare":
              preparations += 1;
              return {
                ok: true,
                result: {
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
                        resources: [
                          { name: "readme", uri: "fixture://readme" },
                        ],
                        resourceTemplates: [],
                        serverName: "fixture",
                        tools: [],
                      },
                    ],
                  },
                  status: "ready",
                },
              };
            case "mcp.resources.list":
              resourceLists += 1;
              if (resourceLists === 2) {
                return {
                  errorCode: "mcp_session_stale",
                  errorMessage: "stale fixture preview",
                  ok: false,
                };
              }
              return {
                ok: true,
                result: {
                  resources: [{ name: "readme", uri: "fixture://readme" }],
                  resourceTemplates: [],
                },
              };
            case "mcp.session.recover":
              throw new Error("Preview validation must not recover a binding");
            default:
              throw new Error(`Unexpected MCP command ${request.command.type}`);
          }
        },
      });

      const first = await harness.app.request(
        `/api/v1/threads/${thread.id}/mcp/resources`,
      );
      const second = await harness.app.request(
        `/api/v1/threads/${thread.id}/mcp/resources`,
      );

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(preparations).toBe(2);
      expect(resourceLists).toBe(3);
    });
  });

  it("shows an OAuth challenge before authorization starts without submitting a turn", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "mcp-pre-turn-auth-host",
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
      await writeFile(
        join(harness.config.dataDir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            fixture: { type: "http", url: "https://mcp.example.test" },
          },
        }),
      );
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle(request) {
          if (request.command.type === "mcp.session.prepare") {
            return {
              ok: true,
              result: {
                binding: {
                  sessionId: request.command.preparationId,
                  snapshotHash: request.command.snapshotHash,
                },
                challengeId: "challenge",
                serverName: "fixture",
                status: "authorization_required",
              },
            };
          }
          throw new Error(`Unexpected MCP command ${request.command.type}`);
        },
      });

      const notifications: string[][] = [];
      const stop = harness.hub.onChangedMessage((message) => {
        if (message.entity === "thread" && message.id === thread.id) {
          notifications.push([...message.changes]);
        }
      });

      try {
        const response = await harness.app.request(
          `/api/v1/threads/${thread.id}/head-state`,
        );
        expect(response.status).toBe(200);
        await expect(readJson(response)).resolves.toMatchObject({
          mcp: {
            authorizations: [
              expect.objectContaining({
                serverName: "fixture",
                state: "required",
              }),
            ],
            prompts: [],
          },
        });
        await harness.app.request(`/api/v1/threads/${thread.id}/head-state`);
        expect(notifications).toEqual([["interactions-changed"]]);
      } finally {
        stop();
      }
      expect(
        listQueuedThreadCommands(harness, "thread.start", thread.id),
      ).toEqual([]);
      expect(
        listQueuedThreadCommands(harness, "turn.submit", thread.id),
      ).toEqual([]);
    });
  });

  it("reprepares a stale authorization challenge before an explicit retry", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "mcp-stale-authorization-host",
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
      await writeFile(
        join(harness.config.dataDir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            fixture: { type: "http", url: "https://mcp.example.test" },
          },
        }),
      );
      let authorizationFinishes = 0;
      let authorizationStarts = 0;
      let preparations = 0;
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle(request) {
          switch (request.command.type) {
            case "mcp.session.prepare":
              preparations += 1;
              return {
                ok: true,
                result: {
                  binding: {
                    sessionId: `mcp-authorization-session-${preparations}`,
                    snapshotHash: request.command.snapshotHash,
                  },
                  challengeId: `challenge-${preparations}`,
                  serverName: "fixture",
                  status: "authorization_required",
                },
              };
            case "mcp.authorization.start":
              authorizationStarts += 1;
              if (authorizationStarts === 1) {
                return {
                  errorCode: "mcp_session_stale",
                  errorMessage: "expired authorization fixture",
                  ok: false,
                };
              }
              return {
                ok: true,
                result: {
                  authorizationUrl: "https://issuer.example.test/authorize",
                },
              };
            case "mcp.authorization.finish":
              authorizationFinishes += 1;
              return { ok: true, result: { authorized: true } };
            case "mcp.authorization.cancel":
              return { ok: true, result: { cancelled: true } };
            default:
              throw new Error(`Unexpected MCP command ${request.command.type}`);
          }
        },
      });

      const notifications: string[][] = [];
      const stop = harness.hub.onChangedMessage((message) => {
        if (message.entity === "thread" && message.id === thread.id) {
          notifications.push([...message.changes]);
        }
      });
      const authorize = (sessionId: string) =>
        harness.app.request(`/api/v1/threads/${thread.id}/mcp/auth/start`, {
          body: JSON.stringify({ serverName: "fixture", sessionId }),
          headers: { "content-type": "application/json" },
          method: "POST",
        });

      try {
        const firstHead = await harness.app.request(
          `/api/v1/threads/${thread.id}/head-state`,
        );
        expect(firstHead.status).toBe(200);
        await expect(readJson(firstHead)).resolves.toMatchObject({
          mcp: {
            authorizations: [
              expect.objectContaining({ id: "challenge-1", state: "required" }),
            ],
          },
        });

        const staleStart = await authorize("mcp-authorization-session-1");
        expect(staleStart.status).toBe(409);
        await expect(readJson(staleStart)).resolves.toMatchObject({
          code: "mcp_authorization_changed",
        });
        expect(authorizationFinishes).toBe(0);

        const refreshedHead = await harness.app.request(
          `/api/v1/threads/${thread.id}/head-state`,
        );
        expect(refreshedHead.status).toBe(200);
        await expect(readJson(refreshedHead)).resolves.toMatchObject({
          mcp: {
            authorizations: [
              expect.objectContaining({ id: "challenge-2", state: "required" }),
            ],
          },
        });
        await harness.app.request(`/api/v1/threads/${thread.id}/head-state`);
        expect(preparations).toBe(2);
        expect(notifications).toEqual([
          ["interactions-changed"],
          ["interactions-changed"],
          ["interactions-changed"],
        ]);

        const retry = await authorize("mcp-authorization-session-2");
        expect(retry.status).toBe(200);
        await expect(readJson(retry)).resolves.toMatchObject({
          state: "pending",
        });
        expect(authorizationStarts).toBe(2);
        expect(authorizationFinishes).toBe(0);
      } finally {
        stop();
      }
      expect(
        listQueuedThreadCommands(harness, "thread.start", thread.id),
      ).toEqual([]);
      expect(
        listQueuedThreadCommands(harness, "turn.submit", thread.id),
      ).toEqual([]);
    });
  });

  it("refuses machine and delegated OAuth ingress for authorization management", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "mcp-route-host" });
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
      const request = (headers: Record<string, string>) =>
        harness.app.request(`/api/v1/threads/${thread.id}/mcp/auth/start`, {
          body: JSON.stringify({ serverName: "fixture", sessionId: "session" }),
          headers: { "content-type": "application/json", ...headers },
          method: "POST",
        });

      const blockedConnections: Record<string, string>[] = [
        { "x-bb-gate-auth": "machine" },
        { "x-bb-gate-auth": "oauth", "x-bb-gate-oauth-scope": "bb" },
      ];
      for (const headers of blockedConnections) {
        const response = await request(headers);
        expect(response.status).toBe(403);
        await expect(readJson(response)).resolves.toMatchObject({
          code: "mcp_authorization_management_forbidden",
          message:
            "This connection cannot manage MCP authorization. Use the BB application or local CLI.",
        });
      }
    });
  });

  it("returns a no-store, no-referrer callback page without echoing callback data", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "mcp-callback-host",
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
        `/api/v1/threads/${thread.id}/mcp/auth/callback?state=state&code=secret-code`,
      );

      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      const body = await response.text();
      expect(body).toContain("history.replaceState");
      expect(body).not.toContain("secret-code");
    });
  });
});
