import { randomUUID } from "node:crypto";
import type {
  DynamicTool,
  McpPreparedSession,
  McpPrepareResult,
  McpSessionBinding,
  McpSessionScope,
  PermissionEscalation,
  PermissionMode,
} from "@bb/domain";
import type { HostDaemonContributedEnvEntry } from "@bb/host-daemon-contract";
import { callHostOnlineRpcForWork } from "../hosts/online-rpc.js";
import type { AppDeps, WorkSessionDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { readMcpConfig } from "./config.js";
import { McpToolCatalog, type McpToolTarget } from "./tools.js";

const MCP_PREPARE_TIMEOUT_MS = 30_000;
const MCP_DISPOSE_TIMEOUT_MS = 10_000;

interface McpSessionRecord {
  grants: Set<string>;
  policy: McpSessionPolicy;
  scope: McpSessionScope;
  session: McpPreparedSession;
  tools: McpToolCatalog;
}

export interface McpAuthorizationChallenge {
  binding: McpSessionBinding;
  challengeId: string;
  policy: McpSessionPolicy;
  scope: McpSessionScope;
  serverName: string;
}

export interface McpSessionPolicy {
  permissionEscalation: PermissionEscalation | null;
  permissionMode: PermissionMode;
}

export interface PrepareMcpSessionArgs {
  contributedEnv: HostDaemonContributedEnvEntry[];
  environmentId: string;
  hostId: string;
  policy: McpSessionPolicy;
  threadId: string;
  workspacePath: string;
}

export type PreparedMcpSession =
  | { status: "empty" }
  | { status: "ready"; session: McpPreparedSession }
  | Extract<McpPrepareResult, { status: "authorization_required" }>;

type McpSessionDeps = WorkSessionDeps & Pick<AppDeps, "config" | "machineAuth">;

function sameScope(left: McpSessionScope, right: McpSessionScope): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.hostId === right.hostId &&
    left.serverInstanceScope === right.serverInstanceScope &&
    left.threadId === right.threadId &&
    left.workspacePath === right.workspacePath
  );
}

export class McpSessionService {
  private readonly activeByThread = new Map<string, McpSessionRecord>();
  private readonly authorizationChallenges = new Map<
    string,
    McpAuthorizationChallenge
  >();
  private readonly candidates = new Map<string, McpSessionRecord>();

  async prepare(
    deps: McpSessionDeps,
    args: PrepareMcpSessionArgs,
    signal?: AbortSignal,
  ): Promise<PreparedMcpSession> {
    const config = await readMcpConfig(deps.config.dataDir);
    const scope: McpSessionScope = {
      environmentId: args.environmentId,
      hostId: args.hostId,
      serverInstanceScope: deps.machineAuth.serverInstanceScope,
      threadId: args.threadId,
      workspacePath: args.workspacePath,
    };
    const active = this.activeByThread.get(args.threadId);
    if (
      active !== undefined &&
      sameScope(active.scope, scope) &&
      active.session.binding.snapshotHash === config.snapshotHash
    ) {
      active.policy = args.policy;
      return { status: "ready", session: active.session };
    }
    const candidate = [...this.candidates.values()].find(
      (entry) =>
        sameScope(entry.scope, scope) &&
        entry.session.binding.snapshotHash === config.snapshotHash,
    );
    if (candidate !== undefined) {
      candidate.policy = args.policy;
      return { status: "ready", session: candidate.session };
    }
    const challenge = [...this.authorizationChallenges.values()].find(
      (entry) =>
        sameScope(entry.scope, scope) &&
        entry.binding.snapshotHash === config.snapshotHash,
    );
    if (challenge !== undefined) {
      challenge.policy = args.policy;
      return {
        binding: challenge.binding,
        challengeId: challenge.challengeId,
        serverName: challenge.serverName,
        status: "authorization_required",
      };
    }

    const preparationId = randomUUID();
    const result = await callHostOnlineRpcForWork(deps, {
      command: {
        type: "mcp.session.prepare",
        config: config.config,
        contributedEnv: args.contributedEnv,
        preparationId,
        scope,
        snapshotHash: config.snapshotHash,
      },
      hostId: args.hostId,
      signal,
      timeoutMs: MCP_PREPARE_TIMEOUT_MS,
    });
    if (result.status === "authorization_required") {
      this.authorizationChallenges.set(result.binding.sessionId, {
        binding: result.binding,
        challengeId: result.challengeId,
        policy: args.policy,
        scope,
        serverName: result.serverName,
      });
      return result;
    }

    const record = {
      scope,
      session: result.session,
      grants: new Set<string>(),
      policy: args.policy,
      tools: new McpToolCatalog(),
    };
    try {
      record.tools.register(record.session);
    } catch (error) {
      try {
        await this.disposeRecord(deps, record, signal);
      } catch {
        deps.logger.warn(
          "MCP session cleanup after catalog registration failure failed",
        );
      }
      throw error;
    }
    if (Object.keys(config.config.mcpServers).length === 0) {
      await this.disposeRecord(deps, record, signal);
      return { status: "empty" };
    }
    this.candidates.set(record.session.binding.sessionId, record);
    this.authorizationChallenges.delete(record.session.binding.sessionId);
    return { status: "ready", session: record.session };
  }

  async activate(
    deps: McpSessionDeps,
    binding: McpSessionBinding,
    signal?: AbortSignal,
  ): Promise<void> {
    const candidate = this.candidates.get(binding.sessionId);
    if (
      candidate === undefined ||
      candidate.session.binding.snapshotHash !== binding.snapshotHash
    ) {
      return;
    }
    this.candidates.delete(binding.sessionId);
    const previous = this.activeByThread.get(candidate.scope.threadId);
    this.activeByThread.set(candidate.scope.threadId, candidate);
    if (
      previous !== undefined &&
      previous.session.binding.sessionId !== binding.sessionId
    ) {
      await this.disposeRecord(deps, previous, signal);
    }
  }

  async releaseThread(
    deps: McpSessionDeps,
    threadId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const records = [
      this.activeByThread.get(threadId),
      ...[...this.candidates.values()].filter(
        (candidate) => candidate.scope.threadId === threadId,
      ),
    ].filter((record): record is McpSessionRecord => record !== undefined);
    this.activeByThread.delete(threadId);
    for (const record of records) {
      this.candidates.delete(record.session.binding.sessionId);
      await this.disposeRecord(deps, record, signal);
    }
  }

  async recover(
    deps: McpSessionDeps,
    args: { binding: McpSessionBinding; threadId: string },
    signal?: AbortSignal,
  ): Promise<McpPreparedSession | null> {
    const active = this.activeByThread.get(args.threadId);
    if (
      active === undefined ||
      active.session.binding.sessionId !== args.binding.sessionId ||
      active.session.binding.snapshotHash !== args.binding.snapshotHash
    ) {
      return null;
    }
    const result = await callHostOnlineRpcForWork(deps, {
      command: {
        type: "mcp.session.recover",
        binding: active.session.binding,
        scope: active.scope,
      },
      hostId: active.scope.hostId,
      signal,
      timeoutMs: MCP_PREPARE_TIMEOUT_MS,
    });
    if (
      result.session === null ||
      result.session.binding.sessionId !== args.binding.sessionId ||
      result.session.binding.snapshotHash !== args.binding.snapshotHash
    ) {
      return null;
    }
    active.session = result.session;
    return result.session;
  }

  async recoverCandidate(
    deps: McpSessionDeps,
    args: { binding: McpSessionBinding; threadId: string },
    signal?: AbortSignal,
  ): Promise<McpPreparedSession | null> {
    const candidate = this.candidates.get(args.binding.sessionId);
    if (
      candidate === undefined ||
      candidate.scope.threadId !== args.threadId ||
      candidate.session.binding.snapshotHash !== args.binding.snapshotHash
    ) {
      return null;
    }
    const result = await callHostOnlineRpcForWork(deps, {
      command: {
        type: "mcp.session.recover",
        binding: candidate.session.binding,
        scope: candidate.scope,
      },
      hostId: candidate.scope.hostId,
      signal,
      timeoutMs: MCP_PREPARE_TIMEOUT_MS,
    });
    if (
      result.session === null ||
      result.session.binding.sessionId !== args.binding.sessionId ||
      result.session.binding.snapshotHash !== args.binding.snapshotHash
    ) {
      this.candidates.delete(args.binding.sessionId);
      return null;
    }
    candidate.session = result.session;
    return result.session;
  }

  async validateCandidate(
    deps: McpSessionDeps,
    args: { binding: McpSessionBinding; threadId: string },
    signal?: AbortSignal,
  ): Promise<McpPreparedSession | null> {
    const candidate = this.candidates.get(args.binding.sessionId);
    if (
      candidate === undefined ||
      candidate.scope.threadId !== args.threadId ||
      candidate.session.binding.snapshotHash !== args.binding.snapshotHash
    ) {
      return null;
    }
    const catalog = candidate.session.catalogs[0];
    if (catalog === undefined) return candidate.session;
    try {
      const result = await callHostOnlineRpcForWork(deps, {
        command: {
          type: "mcp.resources.list",
          binding: candidate.session.binding,
          scope: candidate.scope,
          serverName: catalog.serverName,
        },
        hostId: candidate.scope.hostId,
        signal,
        timeoutMs: MCP_PREPARE_TIMEOUT_MS,
      });
      this.replaceCatalog(candidate.session.binding, catalog.serverName, {
        ...result,
        prompts: catalog.prompts,
      });
      return candidate.session;
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.body.code === "mcp_session_stale"
      ) {
        this.candidates.delete(args.binding.sessionId);
        return null;
      }
      throw error;
    }
  }

  async recoverBound(
    deps: McpSessionDeps,
    args: {
      binding: McpSessionBinding;
      environmentId: string;
      hostId: string;
      policy: McpSessionPolicy;
      threadId: string;
      workspacePath: string;
    },
    signal?: AbortSignal,
  ): Promise<McpPreparedSession | null> {
    const scope: McpSessionScope = {
      environmentId: args.environmentId,
      hostId: args.hostId,
      serverInstanceScope: deps.machineAuth.serverInstanceScope,
      threadId: args.threadId,
      workspacePath: args.workspacePath,
    };
    const result = await callHostOnlineRpcForWork(deps, {
      command: {
        type: "mcp.session.recover",
        binding: args.binding,
        scope,
      },
      hostId: args.hostId,
      signal,
      timeoutMs: MCP_PREPARE_TIMEOUT_MS,
    });
    if (
      result.session === null ||
      result.session.binding.sessionId !== args.binding.sessionId ||
      result.session.binding.snapshotHash !== args.binding.snapshotHash
    ) {
      return null;
    }
    const record = {
      grants: new Set<string>(),
      policy: args.policy,
      scope,
      session: result.session,
      tools: new McpToolCatalog(),
    };
    record.tools.register(record.session);
    this.activeByThread.set(args.threadId, record);
    return result.session;
  }

  active(threadId: string): McpPreparedSession | null {
    return this.activeByThread.get(threadId)?.session ?? null;
  }

  current(threadId: string): McpPreparedSession | null {
    const active = this.active(threadId);
    if (active !== null) return active;
    for (const candidate of this.candidates.values()) {
      if (candidate.scope.threadId === threadId) return candidate.session;
    }
    return null;
  }

  currentForScope(args: {
    environmentId: string;
    hostId: string;
    threadId: string;
    workspacePath: string;
  }): McpPreparedSession | null {
    const matches = (scope: McpSessionScope): boolean =>
      scope.environmentId === args.environmentId &&
      scope.hostId === args.hostId &&
      scope.workspacePath === args.workspacePath;
    const active = this.activeByThread.get(args.threadId);
    if (active !== undefined && matches(active.scope)) return active.session;
    for (const candidate of this.candidates.values()) {
      if (
        candidate.scope.threadId === args.threadId &&
        matches(candidate.scope)
      ) {
        return candidate.session;
      }
    }
    return null;
  }

  candidate(threadId: string): McpPreparedSession | null {
    for (const candidate of this.candidates.values()) {
      if (candidate.scope.threadId === threadId) return candidate.session;
    }
    return null;
  }

  authorizationChallenge(
    threadId: string,
    sessionId: string,
  ): McpAuthorizationChallenge | null {
    const challenge = this.authorizationChallenges.get(sessionId);
    return challenge?.scope.threadId === threadId ? challenge : null;
  }

  clearAuthorizationChallenge(sessionId: string): void {
    this.authorizationChallenges.delete(sessionId);
  }

  authorizationChallengesForThread(
    threadId: string,
  ): McpAuthorizationChallenge[] {
    return [...this.authorizationChallenges.values()].filter(
      (challenge) => challenge.scope.threadId === threadId,
    );
  }

  forgetBinding(binding: McpSessionBinding): void {
    this.authorizationChallenges.delete(binding.sessionId);
    const candidate = this.candidates.get(binding.sessionId);
    if (candidate?.session.binding.snapshotHash === binding.snapshotHash) {
      this.candidates.delete(binding.sessionId);
    }
    for (const [threadId, active] of this.activeByThread) {
      if (
        active.session.binding.sessionId === binding.sessionId &&
        active.session.binding.snapshotHash === binding.snapshotHash
      ) {
        this.activeByThread.delete(threadId);
      }
    }
  }

  prepared(
    threadId: string,
    sessionId: string,
  ): { scope: McpSessionScope; session: McpPreparedSession } | null {
    const active = this.activeByThread.get(threadId);
    if (active?.session.binding.sessionId === sessionId) {
      return { scope: active.scope, session: active.session };
    }
    const candidate = this.candidates.get(sessionId);
    if (candidate?.scope.threadId === threadId) {
      return { scope: candidate.scope, session: candidate.session };
    }
    return null;
  }

  replaceCatalog(
    binding: McpSessionBinding,
    serverName: string,
    catalog: Pick<
      McpPreparedSession["catalogs"][number],
      "prompts" | "resources" | "resourceTemplates"
    >,
  ): void {
    const record = this.findRecord(binding);
    if (record === null) return;
    record.session = {
      ...record.session,
      catalogs: record.session.catalogs.map((entry) =>
        entry.serverName === serverName ? { ...entry, ...catalog } : entry,
      ),
    };
  }

  dynamicTools(binding: McpSessionBinding): DynamicTool[] | null {
    const record = this.findRecord(binding);
    return record === null ? null : record.tools.register(record.session);
  }

  toolTarget(binding: McpSessionBinding, name: string): McpToolTarget | null {
    return this.findRecord(binding)?.tools.target(name) ?? null;
  }

  hasGrant(
    binding: McpSessionBinding,
    serverName: string,
    toolName: string,
  ): boolean {
    return (
      this.findRecord(binding)?.grants.has(`${serverName}\u0000${toolName}`) ??
      false
    );
  }

  grant(
    binding: McpSessionBinding,
    serverName: string,
    toolName: string,
  ): void {
    this.findRecord(binding)?.grants.add(`${serverName}\u0000${toolName}`);
  }

  scopeForBinding(binding: McpSessionBinding): McpSessionScope | null {
    return this.findRecord(binding)?.scope ?? null;
  }

  async dispose(deps: McpSessionDeps): Promise<void> {
    const records = [
      ...this.activeByThread.values(),
      ...this.candidates.values(),
    ];
    this.activeByThread.clear();
    this.candidates.clear();
    this.authorizationChallenges.clear();
    for (const record of records) {
      await this.disposeRecord(deps, record);
    }
  }

  private async disposeRecord(
    deps: McpSessionDeps,
    record: McpSessionRecord,
    signal?: AbortSignal,
  ): Promise<void> {
    await callHostOnlineRpcForWork(deps, {
      command: {
        type: "mcp.session.dispose",
        binding: record.session.binding,
        scope: record.scope,
      },
      hostId: record.scope.hostId,
      signal,
      timeoutMs: MCP_DISPOSE_TIMEOUT_MS,
    });
  }

  private findRecord(binding: McpSessionBinding): McpSessionRecord | null {
    const candidate = this.candidates.get(binding.sessionId);
    if (candidate?.session.binding.snapshotHash === binding.snapshotHash) {
      return candidate;
    }
    for (const active of this.activeByThread.values()) {
      if (
        active.session.binding.sessionId === binding.sessionId &&
        active.session.binding.snapshotHash === binding.snapshotHash
      ) {
        return active;
      }
    }
    return null;
  }
}
