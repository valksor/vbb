import { randomUUID } from "node:crypto";
import type { ThreadMcpAuthorizationInteraction } from "@bb/server-contract";
import type { McpSessionBinding, McpSessionScope } from "@bb/domain";
import { callHostOnlineRpcForWork } from "../hosts/online-rpc.js";
import type { AppDeps, WorkSessionDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import {
  getGateAuthKind,
  type RequestHeaderReader,
} from "../../request-context.js";
import type { McpSessionService } from "./sessions.js";
import { allowedAppOrigins } from "../../browser-request-guard.js";
import {
  machineServerUrl,
  serverAccessStatus,
} from "../machines/server-access.js";

const AUTHORIZATION_LIFETIME_MS = 10 * 60_000;

interface McpAuthorizationAttempt {
  attemptId: string;
  binding: McpSessionBinding;
  challengeId: string;
  expiresAt: number;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  generation: number;
  redirectUri: string;
  scope: McpSessionScope;
  serverName: string;
  state: string;
  threadId: string;
}

type McpAuthorizationDeps = WorkSessionDeps &
  Pick<AppDeps, "config" | "machineAuth">;

function callbackUri(appUrl: string, threadId: string): string {
  try {
    const url = new URL(appUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw callbackUnavailable();
    }
    return new URL(
      `/api/v1/threads/${threadId}/mcp/auth/callback`,
      url,
    ).toString();
  } catch {
    throw callbackUnavailable();
  }
}

async function callbackBaseUrl(deps: McpAuthorizationDeps): Promise<string> {
  if (deps.config.appUrl !== undefined) return deps.config.appUrl;
  const direct = machineServerUrl(deps).url;
  if (direct !== null) return direct;
  const access = await serverAccessStatus(deps);
  for (const provider of access.providers) {
    if (
      provider.availability?.status === "available" &&
      provider.availability.serverUrl !== undefined
    ) {
      return provider.availability.serverUrl;
    }
  }
  const loopback = `http://localhost:${deps.config.serverPort}`;
  if (allowedAppOrigins({ config: deps.config }).has(loopback)) {
    return loopback;
  }
  throw callbackUnavailable();
}

function sameBinding(
  left: McpSessionBinding,
  right: McpSessionBinding,
): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.snapshotHash === right.snapshotHash
  );
}

function sameScope(left: McpSessionScope, right: McpSessionScope): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.hostId === right.hostId &&
    left.serverInstanceScope === right.serverInstanceScope &&
    left.threadId === right.threadId &&
    left.workspacePath === right.workspacePath
  );
}

function callbackEndpoint(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

function callbackUnavailable(): ApiError {
  return new ApiError(
    409,
    "mcp_callback_unavailable",
    "BB needs a reachable application address to complete MCP authorization.",
  );
}

function parseCallback(
  callback: URL,
): { code: string | null; issuer: string | null } | null {
  const names = [
    "state",
    "code",
    "error",
    "iss",
    "error_description",
    "error_uri",
  ];
  for (const name of callback.searchParams.keys()) {
    if (!names.includes(name)) return null;
  }
  if (names.some((name) => callback.searchParams.getAll(name).length > 1)) {
    return null;
  }
  const state = callback.searchParams.get("state");
  const code = callback.searchParams.get("code");
  const error = callback.searchParams.get("error");
  if (
    state === null ||
    state.length === 0 ||
    (code === null && error === null) ||
    (code !== null && error !== null) ||
    (code !== null && code.length === 0) ||
    (error !== null && error.length === 0) ||
    ["iss", "error_description", "error_uri"].some(
      (name) =>
        callback.searchParams.has(name) &&
        callback.searchParams.get(name) === "",
    )
  ) {
    return null;
  }
  return { code, issuer: callback.searchParams.get("iss") };
}

export function assertMcpAuthorizationManagementAllowed(
  context: RequestHeaderReader,
): void {
  if (
    getGateAuthKind(context) === "machine" ||
    context.req.header("x-bb-gate-auth") === "oauth"
  ) {
    throw new ApiError(
      403,
      "mcp_authorization_management_forbidden",
      "This connection cannot manage MCP authorization. Use the BB application or local CLI.",
    );
  }
}

export class McpAuthorizationService {
  private readonly attempts = new Map<string, McpAuthorizationAttempt>();
  private readonly generations = new Map<string, number>();
  private disposed = false;

  constructor(
    private readonly sessions: McpSessionService,
    private readonly now: () => number = Date.now,
  ) {}

  async start(
    deps: McpAuthorizationDeps,
    args: { serverName: string; sessionId: string; threadId: string },
    signal: AbortSignal,
  ): Promise<
    | { state: "authorized" }
    | {
        attemptId: string;
        authorizationUrl: string;
        expiresAt: number;
        state: "pending";
      }
  > {
    const challenge = this.sessions.authorizationChallenge(
      args.threadId,
      args.sessionId,
    );
    if (challenge === null || challenge.serverName !== args.serverName) {
      throw new ApiError(
        409,
        "mcp_authorization_changed",
        "The MCP host, endpoint, or configuration changed. Start authorization again.",
      );
    }
    if (
      challenge.scope.serverInstanceScope !==
      deps.machineAuth.serverInstanceScope
    ) {
      throw this.invalid();
    }
    const generation = this.generation(args.threadId);
    const attemptId = randomUUID();
    const state = randomUUID();
    const expiresAt = this.now() + AUTHORIZATION_LIFETIME_MS;
    const redirectUri = callbackUri(await callbackBaseUrl(deps), args.threadId);
    if (!this.challengeCurrent(args.threadId, challenge, generation)) {
      throw this.changed();
    }
    const result = await callHostOnlineRpcForWork(deps, {
      command: {
        type: "mcp.authorization.start",
        attemptId,
        binding: challenge.binding,
        challengeId: challenge.challengeId,
        expiresAt,
        redirectUri,
        scope: challenge.scope,
        serverName: args.serverName,
        state,
      },
      hostId: challenge.scope.hostId,
      signal,
      timeoutMs: 30_000,
    }).catch((error: unknown) => {
      if (
        error instanceof ApiError &&
        (error.body.code === "mcp_session_stale" ||
          error.body.code === "mcp_authorization_changed")
      ) {
        this.sessions.forgetBinding(challenge.binding);
        deps.hub.notifyThread(args.threadId, ["interactions-changed"]);
        throw this.changed();
      }
      throw error;
    });
    const attempt: McpAuthorizationAttempt = {
      attemptId,
      binding: challenge.binding,
      challengeId: challenge.challengeId,
      expiresAt,
      expiryTimer: null,
      generation,
      redirectUri,
      scope: challenge.scope,
      serverName: args.serverName,
      state,
      threadId: args.threadId,
    };
    if (!this.challengeCurrent(args.threadId, challenge, generation)) {
      await this.cancelAttempt(deps, attempt).catch(() => undefined);
      throw this.changed();
    }
    attempt.expiryTimer = setTimeout(() => {
      if (!this.removeAttempt(attempt.attemptId)) return;
      void this.cancelAttempt(deps, attempt).catch((error: unknown) => {
        deps.logger.warn(
          { err: error },
          "MCP authorization expiry cleanup failed",
        );
      });
    }, AUTHORIZATION_LIFETIME_MS);
    this.attempts.set(attemptId, attempt);
    return {
      attemptId,
      authorizationUrl: result.authorizationUrl,
      expiresAt,
      state: "pending",
    };
  }

  async finish(
    deps: McpAuthorizationDeps,
    args: { attemptId: string; callbackUrl: string; threadId: string },
    signal: AbortSignal,
  ): Promise<{ state: "authorized" | "cancelled" }> {
    const attempt = await this.requireAttempt(
      deps,
      args.attemptId,
      args.threadId,
    );
    let callback: URL;
    try {
      callback = new URL(args.callbackUrl);
    } catch {
      throw this.invalid();
    }
    const parsed = parseCallback(callback);
    if (
      callback.username !== "" ||
      callback.password !== "" ||
      callbackEndpoint(callback) !==
        callbackEndpoint(new URL(attempt.redirectUri)) ||
      parsed === null ||
      callback.searchParams.get("state") !== attempt.state
    ) {
      throw this.invalid();
    }
    this.removeAttempt(attempt.attemptId);
    if (parsed.code === null) {
      await this.cancelAttempt(deps, attempt, signal);
      return { state: "cancelled" };
    }
    await callHostOnlineRpcForWork(deps, {
      command: {
        type: "mcp.authorization.finish",
        attemptId: attempt.attemptId,
        binding: attempt.binding,
        code: parsed.code,
        issuer: parsed.issuer,
        scope: attempt.scope,
      },
      hostId: attempt.scope.hostId,
      signal,
      timeoutMs: 30_000,
    });
    if (!this.attemptCurrent(attempt)) {
      await this.disconnectAttempt(deps, attempt).catch(() => undefined);
      throw this.changed();
    }
    this.sessions.clearAuthorizationChallenge(attempt.binding.sessionId);
    return { state: "authorized" };
  }

  async finishCallback(
    deps: McpAuthorizationDeps,
    args: { callbackUrl: string; threadId: string },
    signal: AbortSignal,
  ): Promise<{ state: "authorized" | "cancelled" }> {
    let callback: URL;
    try {
      callback = new URL(args.callbackUrl);
    } catch {
      throw this.invalid();
    }
    const state = callback.searchParams.get("state");
    if (parseCallback(callback) === null || state === null)
      throw this.invalid();
    const attempt = [...this.attempts.values()].find(
      (entry) => entry.threadId === args.threadId && entry.state === state,
    );
    if (attempt === undefined) throw this.invalid();
    return this.finish(
      deps,
      {
        attemptId: attempt.attemptId,
        callbackUrl: args.callbackUrl,
        threadId: args.threadId,
      },
      signal,
    );
  }

  async cancel(
    deps: McpAuthorizationDeps,
    args: { attemptId: string; threadId: string },
    signal: AbortSignal,
  ): Promise<{ state: "cancelled" }> {
    const attempt = await this.requireAttempt(
      deps,
      args.attemptId,
      args.threadId,
    );
    this.removeAttempt(attempt.attemptId);
    await this.cancelAttempt(deps, attempt, signal);
    return { state: "cancelled" };
  }

  async disconnect(
    deps: McpAuthorizationDeps,
    args: { serverName: string; sessionId: string; threadId: string },
    signal: AbortSignal,
  ): Promise<void> {
    const prepared = this.sessions.prepared(args.threadId, args.sessionId);
    const challenge = this.sessions.authorizationChallenge(
      args.threadId,
      args.sessionId,
    );
    const binding = prepared?.session.binding ?? challenge?.binding;
    const scope = prepared?.scope ?? challenge?.scope;
    if (
      binding === undefined ||
      scope === undefined ||
      scope.serverInstanceScope !== deps.machineAuth.serverInstanceScope
    )
      throw this.invalid();
    this.advanceGeneration(args.threadId);
    await callHostOnlineRpcForWork(deps, {
      command: {
        type: "mcp.authorization.disconnect",
        binding,
        scope,
        serverName: args.serverName,
      },
      hostId: scope.hostId,
      signal,
      timeoutMs: 30_000,
    });
    for (const attempt of [...this.attempts.values()]) {
      if (
        attempt.binding.sessionId === binding.sessionId &&
        attempt.binding.snapshotHash === binding.snapshotHash
      ) {
        this.removeAttempt(attempt.attemptId);
      }
    }
    this.sessions.forgetBinding(binding);
  }

  readForThread(threadId: string): ThreadMcpAuthorizationInteraction[] {
    const now = this.now();
    const attempts: ThreadMcpAuthorizationInteraction[] = [
      ...this.attempts.values(),
    ]
      .filter((attempt) => attempt.threadId === threadId)
      .map((attempt) => ({
        expiresAt: attempt.expiresAt,
        id: attempt.attemptId,
        serverName: attempt.serverName,
        sessionId: attempt.binding.sessionId,
        state: attempt.expiresAt > now ? "pending" : "expired",
      }));
    const pendingSessionIds = new Set(
      attempts.map((attempt) => attempt.sessionId),
    );
    return [
      ...this.sessions
        .authorizationChallengesForThread(threadId)
        .filter(
          (challenge) => !pendingSessionIds.has(challenge.binding.sessionId),
        )
        .map((challenge) => ({
          expiresAt: Number.MAX_SAFE_INTEGER,
          id: challenge.challengeId,
          serverName: challenge.serverName,
          sessionId: challenge.binding.sessionId,
          state: "required" as const,
        })),
      ...attempts,
    ];
  }

  async invalidateThread(
    deps: McpAuthorizationDeps,
    threadId: string,
  ): Promise<void> {
    this.advanceGeneration(threadId);
    const attempts = [...this.attempts.values()].filter(
      (attempt) => attempt.threadId === threadId,
    );
    for (const attempt of attempts) this.removeAttempt(attempt.attemptId);
    await Promise.all(
      attempts.map((attempt) => this.cancelAttempt(deps, attempt)),
    );
  }

  async dispose(deps: McpAuthorizationDeps): Promise<void> {
    this.disposed = true;
    const attempts = [...this.attempts.values()];
    for (const attempt of attempts) this.removeAttempt(attempt.attemptId);
    await Promise.all(
      attempts.map((attempt) => this.cancelAttempt(deps, attempt)),
    );
  }

  private async requireAttempt(
    deps: McpAuthorizationDeps,
    attemptId: string,
    threadId: string,
  ): Promise<McpAuthorizationAttempt> {
    const attempt = this.attempts.get(attemptId);
    if (
      attempt === undefined ||
      attempt.threadId !== threadId ||
      attempt.scope.serverInstanceScope !==
        deps.machineAuth.serverInstanceScope ||
      !this.attemptCurrent(attempt)
    ) {
      throw this.invalid();
    }
    if (attempt.expiresAt <= this.now()) {
      this.removeAttempt(attempt.attemptId);
      void this.cancelAttempt(deps, attempt).catch((error: unknown) => {
        deps.logger.warn(
          { err: error },
          "MCP authorization expiry cleanup failed",
        );
      });
      throw this.invalid();
    }
    return attempt;
  }

  private removeAttempt(attemptId: string): boolean {
    const attempt = this.attempts.get(attemptId);
    if (attempt === undefined) return false;
    if (attempt.expiryTimer !== null) clearTimeout(attempt.expiryTimer);
    this.attempts.delete(attemptId);
    return true;
  }

  private async cancelAttempt(
    deps: McpAuthorizationDeps,
    attempt: McpAuthorizationAttempt,
    signal?: AbortSignal,
  ): Promise<void> {
    await callHostOnlineRpcForWork(deps, {
      command: {
        type: "mcp.authorization.cancel",
        attemptId: attempt.attemptId,
        binding: attempt.binding,
        scope: attempt.scope,
      },
      hostId: attempt.scope.hostId,
      signal,
      timeoutMs: 10_000,
    });
  }

  private async disconnectAttempt(
    deps: McpAuthorizationDeps,
    attempt: McpAuthorizationAttempt,
  ): Promise<void> {
    await callHostOnlineRpcForWork(deps, {
      command: {
        type: "mcp.authorization.disconnect",
        binding: attempt.binding,
        scope: attempt.scope,
        serverName: attempt.serverName,
      },
      hostId: attempt.scope.hostId,
      timeoutMs: 10_000,
    });
  }

  private challengeCurrent(
    threadId: string,
    challenge: {
      binding: McpSessionBinding;
      challengeId: string;
      scope: McpSessionScope;
      serverName: string;
    },
    generation: number,
  ): boolean {
    const current = this.sessions.authorizationChallenge(
      threadId,
      challenge.binding.sessionId,
    );
    return (
      !this.disposed &&
      generation === this.generation(threadId) &&
      current !== null &&
      current.challengeId === challenge.challengeId &&
      current.serverName === challenge.serverName &&
      sameBinding(current.binding, challenge.binding) &&
      sameScope(current.scope, challenge.scope)
    );
  }

  private attemptCurrent(attempt: McpAuthorizationAttempt): boolean {
    return this.challengeCurrent(attempt.threadId, attempt, attempt.generation);
  }

  private generation(threadId: string): number {
    return this.generations.get(threadId) ?? 0;
  }

  private advanceGeneration(threadId: string): void {
    this.generations.set(threadId, this.generation(threadId) + 1);
  }

  private changed(): ApiError {
    return new ApiError(
      409,
      "mcp_authorization_changed",
      "The MCP host, endpoint, or configuration changed. Start authorization again.",
    );
  }

  private invalid(): ApiError {
    return new ApiError(
      409,
      "mcp_authorization_invalid",
      "This MCP authorization response is invalid or was already used.",
    );
  }
}
