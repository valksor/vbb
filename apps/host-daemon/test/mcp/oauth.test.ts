import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpCredentialStore } from "../../src/mcp/credentials.js";
import { McpOAuthCoordinator } from "../../src/mcp/oauth.js";
import { mcpScope, startOAuthFixture } from "./fixtures.js";

const paths: string[] = [];

function pauseFetch(
  predicate: (
    input: RequestInfo | URL,
    init: RequestInit | undefined,
  ) => boolean,
): {
  fetch: typeof globalThis.fetch;
  reached: Promise<void>;
  release: () => void;
} {
  let releaseGate!: () => void;
  let observe!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    observe = resolve;
  });
  let paused = false;
  return {
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (!paused && predicate(input, init)) {
        paused = true;
        observe();
        await gate;
      }
      return response;
    },
    reached,
    release: () => releaseGate(),
  };
}

afterEach(async () => {
  await Promise.all(
    paths.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("McpOAuthCoordinator", () => {
  it("uses dynamic registration, exchanges PKCE once, and rotates a refresh token once", async () => {
    const fixture = await startOAuthFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-oauth-"));
    paths.push(privateDataDir);
    let now = 0;
    const scope = mcpScope();
    const coordinator = new McpOAuthCoordinator(
      new McpCredentialStore(privateDataDir),
      fetch,
      () => now,
    );
    try {
      await expect(
        coordinator.start({
          attemptId: "attempt-1",
          endpoint: fixture.endpoint,
          expiresAt: 10_000,
          oauth: null,
          redirectUri: "https://bb.example.test/callback",
          scope,
          serverName: "fixture",
          signal: new AbortController().signal,
          snapshotHash: "snapshot-1",
          state: "state-1",
        }),
      ).resolves.toMatchObject({
        authorizationUrl: expect.stringContaining("/authorize"),
      });
      expect(fixture.registrations()).toBe(1);
      await coordinator.finish({
        attemptId: "attempt-1",
        code: "code-1",
        endpoint: fixture.endpoint,
        issuer: fixture.issuer,
        scope,
        serverName: "fixture",
        signal: new AbortController().signal,
        snapshotHash: "snapshot-1",
      });
      await expect(
        coordinator.authorizationHeader({
          endpoint: fixture.endpoint,
          scope,
          serverName: "fixture",
          signal: new AbortController().signal,
        }),
      ).resolves.toBe("Bearer token-1");
      now = 61_000;
      await expect(
        Promise.all([
          coordinator.authorizationHeader({
            endpoint: fixture.endpoint,
            scope,
            serverName: "fixture",
            signal: new AbortController().signal,
          }),
          coordinator.authorizationHeader({
            endpoint: fixture.endpoint,
            scope,
            serverName: "fixture",
            signal: new AbortController().signal,
          }),
        ]),
      ).resolves.toEqual(["Bearer token-2", "Bearer token-2"]);
      expect(fixture.tokenRequests()).toBe(2);
      await coordinator.disconnect({
        endpoint: fixture.endpoint,
        scope,
        serverName: "fixture",
      });
      await expect(
        coordinator.authorizationHeader({
          endpoint: fixture.endpoint,
          scope,
          serverName: "fixture",
          signal: new AbortController().signal,
        }),
      ).resolves.toBeNull();
    } finally {
      await fixture.close();
    }
  });

  it("rejects a replayed or cross-scope authorization completion", async () => {
    const fixture = await startOAuthFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-oauth-"));
    paths.push(privateDataDir);
    const coordinator = new McpOAuthCoordinator(
      new McpCredentialStore(privateDataDir),
      fetch,
    );
    const scope = mcpScope();
    try {
      await coordinator.start({
        attemptId: "attempt-2",
        endpoint: fixture.endpoint,
        expiresAt: Date.now() + 10_000,
        oauth: {
          clientId: "explicit-client",
          clientMetadataUrl: null,
          clientSecret: null,
          scopes: [],
        },
        redirectUri: "https://bb.example.test/callback",
        scope,
        serverName: "fixture",
        signal: new AbortController().signal,
        snapshotHash: "snapshot-1",
        state: "state-2",
      });
      expect(fixture.registrations()).toBe(0);
      await expect(
        coordinator.finish({
          attemptId: "attempt-2",
          code: "code-2",
          endpoint: fixture.endpoint,
          issuer: fixture.issuer,
          scope: mcpScope({ threadId: "other-thread" }),
          serverName: "fixture",
          signal: new AbortController().signal,
          snapshotHash: "snapshot-1",
        }),
      ).rejects.toThrow(
        "The MCP host, endpoint, or configuration changed. Start authorization again.",
      );
      await expect(
        coordinator.finish({
          attemptId: "attempt-2",
          code: "code-2",
          endpoint: fixture.endpoint,
          issuer: fixture.issuer,
          scope,
          serverName: "fixture",
          signal: new AbortController().signal,
          snapshotHash: "snapshot-1",
        }),
      ).rejects.toThrow(
        "This MCP authorization response is invalid or was already used.",
      );
    } finally {
      await fixture.close();
    }
  });

  it("rejects an expired authorization attempt before code exchange", async () => {
    const fixture = await startOAuthFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-oauth-"));
    paths.push(privateDataDir);
    let now = 0;
    const scope = mcpScope();
    const coordinator = new McpOAuthCoordinator(
      new McpCredentialStore(privateDataDir),
      fetch,
      () => now,
    );
    const identity = {
      endpoint: fixture.endpoint,
      scope,
      serverName: "fixture",
    };
    const signal = new AbortController().signal;
    try {
      await coordinator.start({
        ...identity,
        attemptId: "expired",
        expiresAt: 10_000,
        oauth: null,
        redirectUri: "https://bb.example.test/callback",
        signal,
        snapshotHash: "snapshot-1",
        state: "state-expired",
      });
      now = 10_000;
      await expect(
        coordinator.finish({
          ...identity,
          attemptId: "expired",
          code: "code",
          issuer: fixture.issuer,
          signal,
          snapshotHash: "snapshot-1",
        }),
      ).rejects.toThrow(
        "This MCP authorization request expired. Start authorization again.",
      );
      expect(fixture.tokenRequests()).toBe(0);
    } finally {
      await fixture.close();
    }
  });

  it("does not repeat an ambiguous authorization-code exchange", async () => {
    const fixture = await startOAuthFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-oauth-"));
    paths.push(privateDataDir);
    const fetchWithLostResponse: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (String(init?.body ?? "").includes("grant_type=authorization_code"))
        throw new Error("response lost");
      return response;
    };
    const scope = mcpScope();
    const coordinator = new McpOAuthCoordinator(
      new McpCredentialStore(privateDataDir),
      fetchWithLostResponse,
    );
    const identity = {
      endpoint: fixture.endpoint,
      scope,
      serverName: "fixture",
    };
    const signal = new AbortController().signal;
    try {
      await coordinator.start({
        ...identity,
        attemptId: "ambiguous",
        expiresAt: Date.now() + 10_000,
        oauth: null,
        redirectUri: "https://bb.example.test/callback",
        signal,
        snapshotHash: "snapshot-1",
        state: "state-ambiguous",
      });
      await expect(
        coordinator.finish({
          ...identity,
          attemptId: "ambiguous",
          code: "code",
          issuer: fixture.issuer,
          signal,
          snapshotHash: "snapshot-1",
        }),
      ).rejects.toThrow(
        "This MCP authorization response is invalid or was already used.",
      );
      await expect(
        coordinator.finish({
          ...identity,
          attemptId: "ambiguous",
          code: "code",
          issuer: fixture.issuer,
          signal,
          snapshotHash: "snapshot-1",
        }),
      ).rejects.toThrow(
        "This MCP authorization response is invalid or was already used.",
      );
      expect(fixture.tokenRequests()).toBe(1);
    } finally {
      await fixture.close();
    }
  });

  it("rejects a wrong issuer before exchange and removes revoked credentials", async () => {
    const fixture = await startOAuthFixture({ revokeRefreshToken: true });
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-oauth-"));
    paths.push(privateDataDir);
    let now = 0;
    const scope = mcpScope();
    const coordinator = new McpOAuthCoordinator(
      new McpCredentialStore(privateDataDir),
      fetch,
      () => now,
    );
    const signal = new AbortController().signal;
    try {
      await coordinator.start({
        attemptId: "attempt-wrong-issuer",
        endpoint: fixture.endpoint,
        expiresAt: 10_000,
        oauth: null,
        redirectUri: "https://bb.example.test/callback",
        scope,
        serverName: "fixture",
        signal,
        snapshotHash: "snapshot-1",
        state: "state-wrong-issuer",
      });
      await expect(
        coordinator.finish({
          attemptId: "attempt-wrong-issuer",
          code: "code",
          endpoint: fixture.endpoint,
          issuer: "https://wrong.example.test",
          scope,
          serverName: "fixture",
          signal,
          snapshotHash: "snapshot-1",
        }),
      ).rejects.toThrow(
        "The MCP host, endpoint, or configuration changed. Start authorization again.",
      );
      await coordinator.start({
        attemptId: "attempt-revoked",
        endpoint: fixture.endpoint,
        expiresAt: 10_000,
        oauth: null,
        redirectUri: "https://bb.example.test/callback",
        scope,
        serverName: "fixture",
        signal,
        snapshotHash: "snapshot-1",
        state: "state-revoked",
      });
      await coordinator.finish({
        attemptId: "attempt-revoked",
        code: "code",
        endpoint: fixture.endpoint,
        issuer: fixture.issuer,
        scope,
        serverName: "fixture",
        signal,
        snapshotHash: "snapshot-1",
      });
      now = 61_000;
      await expect(
        coordinator.authorizationHeader({
          endpoint: fixture.endpoint,
          scope,
          serverName: "fixture",
          signal,
        }),
      ).resolves.toBeNull();
      await expect(
        coordinator.authorizationHeader({
          endpoint: fixture.endpoint,
          scope,
          serverName: "fixture",
          signal,
        }),
      ).resolves.toBeNull();
      expect(fixture.tokenRequests()).toBe(2);
    } finally {
      await fixture.close();
    }
  });

  it("requires reauthorization when the configured client identity changes", async () => {
    const fixture = await startOAuthFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-oauth-"));
    paths.push(privateDataDir);
    const scope = mcpScope();
    const coordinator = new McpOAuthCoordinator(
      new McpCredentialStore(privateDataDir),
      fetch,
    );
    const signal = new AbortController().signal;
    const explicit = {
      clientId: "configured-client",
      clientMetadataUrl: null,
      clientSecret: null,
      scopes: [],
    };
    try {
      await coordinator.start({
        attemptId: "attempt-dynamic",
        endpoint: fixture.endpoint,
        expiresAt: Date.now() + 10_000,
        oauth: null,
        redirectUri: "https://bb.example.test/callback",
        scope,
        serverName: "fixture",
        signal,
        snapshotHash: "snapshot-1",
        state: "state-dynamic",
      });
      await coordinator.finish({
        attemptId: "attempt-dynamic",
        code: "code",
        endpoint: fixture.endpoint,
        issuer: fixture.issuer,
        scope,
        serverName: "fixture",
        signal,
        snapshotHash: "snapshot-1",
      });
      await expect(
        coordinator.authorizationHeader({
          endpoint: fixture.endpoint,
          oauth: explicit,
          scope,
          serverName: "fixture",
          signal,
        }),
      ).resolves.toBeNull();
      await coordinator.start({
        attemptId: "attempt-explicit",
        endpoint: fixture.endpoint,
        expiresAt: Date.now() + 10_000,
        oauth: explicit,
        redirectUri: "https://bb.example.test/callback",
        scope,
        serverName: "fixture",
        signal,
        snapshotHash: "snapshot-1",
        state: "state-explicit",
      });
      await coordinator.finish({
        attemptId: "attempt-explicit",
        code: "code",
        endpoint: fixture.endpoint,
        issuer: fixture.issuer,
        scope,
        serverName: "fixture",
        signal,
        snapshotHash: "snapshot-1",
      });
      await expect(
        coordinator.authorizationHeader({
          endpoint: fixture.endpoint,
          oauth: explicit,
          scope,
          serverName: "fixture",
          signal,
        }),
      ).resolves.toBe("Bearer token-2");
      expect(fixture.registrations()).toBe(1);
    } finally {
      await fixture.close();
    }
  });

  it("does not restore credentials when disconnect races a refresh", async () => {
    const fixture = await startOAuthFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-oauth-"));
    paths.push(privateDataDir);
    let now = 0;
    let release!: () => void;
    let observed!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refreshObserved = new Promise<void>((resolve) => {
      observed = resolve;
    });
    const controlledFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (String(init?.body ?? "").includes("grant_type=refresh_token")) {
        observed();
        await gate;
      }
      return response;
    };
    const scope = mcpScope();
    const coordinator = new McpOAuthCoordinator(
      new McpCredentialStore(privateDataDir),
      controlledFetch,
      () => now,
    );
    const identity = {
      endpoint: fixture.endpoint,
      scope,
      serverName: "fixture",
    };
    const signal = new AbortController().signal;
    try {
      await coordinator.start({
        ...identity,
        attemptId: "disconnect-refresh",
        expiresAt: 10_000,
        oauth: null,
        redirectUri: "https://bb.example.test/callback",
        signal,
        snapshotHash: "snapshot-1",
        state: "state-disconnect-refresh",
      });
      await coordinator.finish({
        ...identity,
        attemptId: "disconnect-refresh",
        code: "code",
        issuer: fixture.issuer,
        signal,
        snapshotHash: "snapshot-1",
      });
      now = 61_000;
      const refreshing = coordinator.authorizationHeader({
        ...identity,
        signal,
      });
      await refreshObserved;
      await coordinator.disconnect(identity);
      await expect(coordinator.hasRegistration(identity)).resolves.toBe(false);
      release();
      await expect(refreshing).resolves.toBeNull();
      await expect(coordinator.hasRegistration(identity)).resolves.toBe(false);
      await coordinator.start({
        ...identity,
        attemptId: "after-disconnect",
        expiresAt: 70_000,
        oauth: null,
        redirectUri: "https://bb.example.test/callback",
        signal,
        snapshotHash: "snapshot-1",
        state: "state-after-disconnect",
      });
      await coordinator.finish({
        ...identity,
        attemptId: "after-disconnect",
        code: "code",
        issuer: fixture.issuer,
        signal,
        snapshotHash: "snapshot-1",
      });
      await expect(coordinator.hasRegistration(identity)).resolves.toBe(true);
    } finally {
      release();
      await fixture.close();
    }
  });

  it("cancels a paused refresh without cancelling another thread's authorization", async () => {
    const fixture = await startOAuthFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-oauth-"));
    paths.push(privateDataDir);
    let now = 0;
    const paused = pauseFetch((_, init) =>
      String(init?.body ?? "").includes("grant_type=refresh_token"),
    );
    const scope = mcpScope();
    const otherScope = mcpScope({ threadId: "other-thread" });
    const coordinator = new McpOAuthCoordinator(
      new McpCredentialStore(privateDataDir),
      paused.fetch,
      () => now,
    );
    const identity = {
      endpoint: fixture.endpoint,
      scope,
      serverName: "fixture",
    };
    const signal = new AbortController().signal;
    try {
      await coordinator.start({
        ...identity,
        attemptId: "refresh-cancelled",
        expiresAt: 10_000,
        oauth: null,
        redirectUri: "https://bb.example.test/callback",
        signal,
        snapshotHash: "snapshot-1",
        state: "state-refresh-cancelled",
      });
      await coordinator.start({
        ...identity,
        attemptId: "other-thread",
        expiresAt: 120_000,
        oauth: null,
        redirectUri: "https://bb.example.test/callback",
        scope: otherScope,
        signal,
        snapshotHash: "snapshot-other",
        state: "state-other-thread",
      });
      await coordinator.finish({
        ...identity,
        attemptId: "refresh-cancelled",
        code: "code",
        issuer: fixture.issuer,
        signal,
        snapshotHash: "snapshot-1",
      });
      now = 61_000;
      const refreshing = coordinator.authorizationHeader({
        ...identity,
        signal,
      });
      await paused.reached;
      expect(coordinator.pendingServer("other-thread")).not.toBeNull();
      coordinator.cancelScope(scope, "snapshot-1");
      expect(coordinator.pendingServer("other-thread")).not.toBeNull();
      paused.release();
      await expect(refreshing).resolves.toBeNull();
      await expect(
        coordinator.authorizationHeader({ ...identity, signal }),
      ).resolves.toBe("Bearer token-3");
      expect(fixture.tokenRequests()).toBe(3);
    } finally {
      paused.release();
      await fixture.close();
    }
  });

  it("keeps a replacement session's refresh when the old session is cancelled", async () => {
    const fixture = await startOAuthFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-oauth-"));
    paths.push(privateDataDir);
    let now = 0;
    const paused = pauseFetch((_, init) =>
      String(init?.body ?? "").includes("grant_type=refresh_token"),
    );
    const scope = mcpScope();
    const coordinator = new McpOAuthCoordinator(
      new McpCredentialStore(privateDataDir),
      paused.fetch,
      () => now,
    );
    const identity = {
      endpoint: fixture.endpoint,
      scope,
      serverName: "fixture",
    };
    const signal = new AbortController().signal;
    const oldRecord = Symbol();
    const replacementRecord = Symbol();
    try {
      await coordinator.start({
        ...identity,
        attemptId: "replacement-seed",
        expiresAt: 10_000,
        oauth: null,
        redirectUri: "https://bb.example.test/callback",
        signal,
        snapshotHash: "snapshot-1",
        state: "state-replacement-seed",
      });
      await coordinator.finish({
        ...identity,
        attemptId: "replacement-seed",
        code: "code",
        issuer: fixture.issuer,
        signal,
        snapshotHash: "snapshot-1",
      });
      now = 61_000;
      const oldRefresh = coordinator.authorizationHeader({
        ...identity,
        recordIdentity: oldRecord,
        signal,
        snapshotHash: "snapshot-1",
      });
      await paused.reached;
      const replacementRefresh = coordinator.authorizationHeader({
        ...identity,
        recordIdentity: replacementRecord,
        signal,
        snapshotHash: "snapshot-1",
      });
      coordinator.cancelScope(scope, "snapshot-1", oldRecord);
      paused.release();
      await expect(oldRefresh).resolves.toBeNull();
      await expect(replacementRefresh).resolves.toBe("Bearer token-3");
    } finally {
      paused.release();
      await fixture.close();
    }
  });

  it("does not install credentials when disconnect races code exchange", async () => {
    const fixture = await startOAuthFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-oauth-"));
    paths.push(privateDataDir);
    const paused = pauseFetch((_, init) =>
      String(init?.body ?? "").includes("grant_type=authorization_code"),
    );
    const scope = mcpScope();
    const coordinator = new McpOAuthCoordinator(
      new McpCredentialStore(privateDataDir),
      paused.fetch,
    );
    const identity = {
      endpoint: fixture.endpoint,
      scope,
      serverName: "fixture",
    };
    const signal = new AbortController().signal;
    try {
      await coordinator.start({
        ...identity,
        attemptId: "disconnect-exchange",
        expiresAt: Date.now() + 10_000,
        oauth: null,
        redirectUri: "https://bb.example.test/callback",
        signal,
        snapshotHash: "snapshot-1",
        state: "state-disconnect-exchange",
      });
      const finishing = coordinator.finish({
        ...identity,
        attemptId: "disconnect-exchange",
        code: "code",
        issuer: fixture.issuer,
        signal,
        snapshotHash: "snapshot-1",
      });
      await paused.reached;
      await coordinator.disconnect(identity);
      paused.release();
      await expect(finishing).rejects.toThrow(
        "This MCP authorization response is invalid or was already used.",
      );
      await expect(coordinator.hasRegistration(identity)).resolves.toBe(false);
    } finally {
      paused.release();
      await fixture.close();
    }
  });

  it("does not install a delayed registration after configuration reconciliation", async () => {
    const fixture = await startOAuthFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-oauth-"));
    paths.push(privateDataDir);
    const paused = pauseFetch(
      (input) =>
        new URL(input instanceof Request ? input.url : input).pathname ===
        "/register",
    );
    const scope = mcpScope();
    const coordinator = new McpOAuthCoordinator(
      new McpCredentialStore(privateDataDir),
      paused.fetch,
    );
    const identity = {
      endpoint: fixture.endpoint,
      scope,
      serverName: "fixture",
    };
    const signal = new AbortController().signal;
    try {
      const starting = coordinator.start({
        ...identity,
        attemptId: "reconcile-registration",
        expiresAt: Date.now() + 10_000,
        oauth: null,
        redirectUri: "https://bb.example.test/callback",
        signal,
        snapshotHash: "snapshot-1",
        state: "state-reconcile-registration",
      });
      await paused.reached;
      await coordinator.reconcile(
        {
          hostId: scope.hostId,
          serverInstanceScope: scope.serverInstanceScope,
        },
        [],
      );
      paused.release();
      await expect(starting).rejects.toThrow(
        "This MCP authorization response is invalid or was already used.",
      );
      await expect(coordinator.hasRegistration(identity)).resolves.toBe(false);
    } finally {
      paused.release();
      await fixture.close();
    }
  });

  it("does not begin authorization for an endpoint removed by reconciliation", async () => {
    const fixture = await startOAuthFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-oauth-"));
    paths.push(privateDataDir);
    const scope = mcpScope();
    const coordinator = new McpOAuthCoordinator(
      new McpCredentialStore(privateDataDir),
      fetch,
    );
    const identity = {
      endpoint: fixture.endpoint,
      scope,
      serverName: "fixture",
    };
    try {
      await coordinator.reconcile(
        {
          hostId: scope.hostId,
          serverInstanceScope: scope.serverInstanceScope,
        },
        [],
      );
      await expect(
        coordinator.start({
          ...identity,
          attemptId: "removed-endpoint",
          expiresAt: Date.now() + 10_000,
          oauth: null,
          redirectUri: "https://bb.example.test/callback",
          signal: new AbortController().signal,
          snapshotHash: "snapshot-1",
          state: "state-removed-endpoint",
        }),
      ).rejects.toThrow(
        "This MCP authorization response is invalid or was already used.",
      );
      expect(fixture.registrations()).toBe(0);
    } finally {
      await fixture.close();
    }
  });
});
