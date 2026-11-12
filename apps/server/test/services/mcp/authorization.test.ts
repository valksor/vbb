import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getAppSettings, setAppSettings } from "@bb/db";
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

interface AuthorizationFixture {
  authorizationCancelCalls: number[];
  authorizationDisconnectCalls: number[];
  authorizationFinishCalls: number[];
  authorizationIssuers: (string | null)[];
  authorizationRedirectUris: string[];
  authorizationStates: string[];
  sessionId: string;
  threadId: string;
}

async function prepareAuthorization(
  harness: TestAppHarness,
  options: {
    onAuthorizationFinish?: () => Promise<void>;
    onAuthorizationStart?: () => Promise<void>;
  } = {},
): Promise<AuthorizationFixture> {
  const authorizationCancelCalls: number[] = [];
  const authorizationDisconnectCalls: number[] = [];
  const authorizationFinishCalls: number[] = [];
  const authorizationIssuers: (string | null)[] = [];
  const authorizationRedirectUris: string[] = [];
  const authorizationStates: string[] = [];
  const { host, session } = seedHostSession(harness.deps, {
    id: "mcp-authorization-host",
  });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: "/tmp/mcp-authorization",
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    path: "/tmp/mcp-authorization",
    projectId: project.id,
    status: "ready",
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
    async handle(request) {
      switch (request.command.type) {
        case "mcp.session.prepare":
          return {
            ok: true,
            result: {
              binding: {
                sessionId: "mcp-authorization-session",
                snapshotHash: request.command.snapshotHash,
              },
              challengeId: "challenge",
              serverName: "fixture",
              status: "authorization_required",
            },
          };
        case "mcp.authorization.start":
          authorizationStates.push(request.command.state);
          authorizationRedirectUris.push(request.command.redirectUri);
          await options.onAuthorizationStart?.();
          return {
            ok: true,
            result: {
              authorizationUrl: "https://issuer.example.test/authorize",
            },
          };
        case "mcp.authorization.finish":
          authorizationFinishCalls.push(authorizationFinishCalls.length);
          authorizationIssuers.push(request.command.issuer);
          await options.onAuthorizationFinish?.();
          return { ok: true, result: { authorized: true } };
        case "mcp.authorization.cancel":
          authorizationCancelCalls.push(authorizationCancelCalls.length);
          return { ok: true, result: { cancelled: true } };
        case "mcp.authorization.disconnect":
          authorizationDisconnectCalls.push(
            authorizationDisconnectCalls.length,
          );
          return { ok: true, result: { disconnected: true } };
        default:
          throw new Error(`Unexpected MCP command ${request.command.type}`);
      }
    },
  });
  const prepared = await harness.deps.mcpSessions.prepare(harness.deps, {
    contributedEnv: [],
    environmentId: environment.id,
    hostId: host.id,
    policy: { permissionEscalation: null, permissionMode: "auto" },
    threadId: thread.id,
    workspacePath: environment.path ?? "",
  });
  if (prepared.status !== "authorization_required") {
    throw new Error("Expected MCP authorization to be required");
  }
  return {
    authorizationCancelCalls,
    authorizationDisconnectCalls,
    authorizationFinishCalls,
    authorizationIssuers,
    authorizationRedirectUris,
    authorizationStates,
    sessionId: prepared.binding.sessionId,
    threadId: thread.id,
  };
}

async function startAuthorization(
  harness: TestAppHarness,
  fixture: AuthorizationFixture,
) {
  const started = await harness.deps.mcpAuthorization.start(
    harness.deps,
    {
      serverName: "fixture",
      sessionId: fixture.sessionId,
      threadId: fixture.threadId,
    },
    new AbortController().signal,
  );
  if (started.state !== "pending") {
    throw new Error("Expected MCP authorization to be pending");
  }
  return started;
}

describe("MCP authorization", () => {
  it("consumes an authorization code once before forwarding the exchange", async () => {
    await withTestHarness(async (harness) => {
      const fixture = await prepareAuthorization(harness);
      const started = await startAuthorization(harness, fixture);
      const state = fixture.authorizationStates.at(-1);
      if (state === undefined) throw new Error("Expected an OAuth state");

      const result = await harness.deps.mcpAuthorization.finish(
        harness.deps,
        {
          attemptId: started.attemptId,
          callbackUrl: `https://bb.example.test/api/v1/threads/${fixture.threadId}/mcp/auth/callback?state=${state}&code=code&iss=https%3A%2F%2Fissuer.example.test`,
          threadId: fixture.threadId,
        },
        new AbortController().signal,
      );

      expect(result).toEqual({ state: "authorized" });
      expect(fixture.authorizationFinishCalls).toHaveLength(1);
      expect(fixture.authorizationIssuers).toEqual([
        "https://issuer.example.test",
      ]);
      await expect(
        harness.deps.mcpAuthorization.finish(
          harness.deps,
          {
            attemptId: started.attemptId,
            callbackUrl: `https://bb.example.test/api/v1/threads/${fixture.threadId}/mcp/auth/callback?state=${state}&code=code&iss=https%3A%2F%2Fissuer.example.test`,
            threadId: fixture.threadId,
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ body: { code: "mcp_authorization_invalid" } });
      expect(fixture.authorizationFinishCalls).toHaveLength(1);
    });
  });

  it("rejects duplicate callback values without consuming the attempt", async () => {
    await withTestHarness(async (harness) => {
      const fixture = await prepareAuthorization(harness);
      const started = await startAuthorization(harness, fixture);

      await expect(
        harness.deps.mcpAuthorization.finish(
          harness.deps,
          {
            attemptId: started.attemptId,
            callbackUrl: `https://bb.example.test/api/v1/threads/${fixture.threadId}/mcp/auth/callback?state=x&state=x&code=code`,
            threadId: fixture.threadId,
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ body: { code: "mcp_authorization_invalid" } });
      expect(
        harness.deps.mcpAuthorization.readForThread(fixture.threadId),
      ).toHaveLength(1);
    });
  });

  it("rejects state and redirect mismatches without forwarding an exchange", async () => {
    await withTestHarness(async (harness) => {
      const fixture = await prepareAuthorization(harness);
      const started = await startAuthorization(harness, fixture);

      for (const callbackUrl of [
        `https://bb.example.test/api/v1/threads/${fixture.threadId}/mcp/auth/callback?state=wrong&code=code`,
        `https://bb.example.test/other?state=${fixture.authorizationStates.at(-1)}&code=code`,
      ]) {
        await expect(
          harness.deps.mcpAuthorization.finish(
            harness.deps,
            {
              attemptId: started.attemptId,
              callbackUrl,
              threadId: fixture.threadId,
            },
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({
          body: { code: "mcp_authorization_invalid" },
        });
      }

      expect(fixture.authorizationFinishCalls).toEqual([]);
      expect(
        harness.deps.mcpAuthorization.readForThread(fixture.threadId),
      ).toHaveLength(1);
    });
  });

  it("cancels an authorization attempt without starting an exchange", async () => {
    await withTestHarness(async (harness) => {
      const fixture = await prepareAuthorization(harness);
      const started = await startAuthorization(harness, fixture);

      await expect(
        harness.deps.mcpAuthorization.cancel(
          harness.deps,
          { attemptId: started.attemptId, threadId: fixture.threadId },
          new AbortController().signal,
        ),
      ).resolves.toEqual({ state: "cancelled" });

      expect(fixture.authorizationCancelCalls).toHaveLength(1);
      expect(fixture.authorizationFinishCalls).toEqual([]);
      expect(
        harness.deps.mcpAuthorization.readForThread(fixture.threadId),
      ).toMatchObject([{ id: "challenge", state: "required" }]);
    });
  });

  it("cancels expired authorization attempts without retrying an exchange", async () => {
    await withTestHarness(async (harness) => {
      const fixture = await prepareAuthorization(harness);
      vi.useFakeTimers();
      try {
        await startAuthorization(harness, fixture);
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        await Promise.resolve();

        expect(
          harness.deps.mcpAuthorization.readForThread(fixture.threadId),
        ).toMatchObject([{ id: "challenge", state: "required" }]);
        expect(fixture.authorizationCancelCalls).toHaveLength(1);
        expect(fixture.authorizationFinishCalls).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("uses the trusted local server address when no application URL is configured", async () => {
    await withTestHarness({ appUrl: undefined }, async (harness) => {
      const fixture = await prepareAuthorization(harness);
      await startAuthorization(harness, fixture);

      expect(fixture.authorizationRedirectUris).toEqual([
        `http://localhost:${harness.config.serverPort}/api/v1/threads/${fixture.threadId}/mcp/auth/callback`,
      ]);
    });
  });

  it("uses the configured reachable server address for authorization callbacks", async () => {
    await withTestHarness({ appUrl: undefined }, async (harness) => {
      setAppSettings(harness.db, {
        ...getAppSettings(harness.db),
        machineServerUrl: "https://bb.remote.example.test/",
      });
      const fixture = await prepareAuthorization(harness);
      await startAuthorization(harness, fixture);

      expect(fixture.authorizationRedirectUris).toEqual([
        `https://bb.remote.example.test/api/v1/threads/${fixture.threadId}/mcp/auth/callback`,
      ]);
    });
  });

  it("cancels a delayed start after its authorization challenge changes", async () => {
    await withTestHarness(async (harness) => {
      let releaseHostStart: (() => void) | undefined;
      let hostStartReceived: (() => void) | undefined;
      const hostStart = new Promise<void>((resolve) => {
        hostStartReceived = resolve;
      });
      const blockedStart = new Promise<void>((resolve) => {
        releaseHostStart = resolve;
      });
      const fixture = await prepareAuthorization(harness, {
        onAuthorizationStart: async () => {
          hostStartReceived?.();
          await blockedStart;
        },
      });
      const started = startAuthorization(harness, fixture);
      await hostStart;
      await harness.deps.mcpAuthorization.invalidateThread(
        harness.deps,
        fixture.threadId,
      );
      releaseHostStart?.();

      await expect(started).rejects.toMatchObject({
        body: { code: "mcp_authorization_changed" },
      });
      expect(fixture.authorizationCancelCalls).toHaveLength(1);
      expect(
        harness.deps.mcpAuthorization.readForThread(fixture.threadId),
      ).toMatchObject([{ id: "challenge", state: "required" }]);
    });
  });

  it("disconnects a delayed exchange after its authorization challenge changes", async () => {
    await withTestHarness(async (harness) => {
      let releaseHostFinish: (() => void) | undefined;
      let hostFinishReceived: (() => void) | undefined;
      const hostFinish = new Promise<void>((resolve) => {
        hostFinishReceived = resolve;
      });
      const blockedFinish = new Promise<void>((resolve) => {
        releaseHostFinish = resolve;
      });
      const fixture = await prepareAuthorization(harness, {
        onAuthorizationFinish: async () => {
          hostFinishReceived?.();
          await blockedFinish;
        },
      });
      const started = await startAuthorization(harness, fixture);
      const state = fixture.authorizationStates.at(-1);
      if (state === undefined) throw new Error("Expected an OAuth state");
      const finishing = harness.deps.mcpAuthorization.finish(
        harness.deps,
        {
          attemptId: started.attemptId,
          callbackUrl: `https://bb.example.test/api/v1/threads/${fixture.threadId}/mcp/auth/callback?state=${state}&code=code`,
          threadId: fixture.threadId,
        },
        new AbortController().signal,
      );
      await hostFinish;
      await harness.deps.mcpAuthorization.invalidateThread(
        harness.deps,
        fixture.threadId,
      );
      releaseHostFinish?.();

      await expect(finishing).rejects.toMatchObject({
        body: { code: "mcp_authorization_changed" },
      });
      expect(fixture.authorizationCancelCalls).toHaveLength(0);
      expect(fixture.authorizationDisconnectCalls).toHaveLength(1);
      expect(
        harness.deps.mcpAuthorization.readForThread(fixture.threadId),
      ).toMatchObject([{ id: "challenge", state: "required" }]);
    });
  });
});
