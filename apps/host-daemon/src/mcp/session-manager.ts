import type { McpServerConfig } from "@bb/config/mcp";
import {
  mcpCallToolResultSchema,
  mcpGetPromptResultSchema,
  mcpListPromptsResultSchema,
  mcpListResourcesResultSchema,
  mcpListResourceTemplatesResultSchema,
  mcpListToolsResultSchema,
  mcpReadResourceResultSchema,
  type McpCallToolResult,
  type McpGetPromptResult,
  type McpPreparedSession,
  type McpPrepareResult,
  type McpPrompt,
  type McpReadResourceResult,
  type McpResource,
  type McpResourceTemplate,
  type McpSessionBinding,
  type McpSessionScope,
  type McpTool,
  mcpServerCapabilitiesSchema,
} from "@bb/domain";
import {
  hostDaemonContributedEnvEntrySchema,
  mcpAuthorizationCancelRequestSchema,
  mcpAuthorizationDisconnectRequestSchema,
  mcpAuthorizationFinishRequestSchema,
  mcpAuthorizationStartRequestSchema,
  mcpDisposeRequestSchema,
  mcpPromptGetRequestSchema,
  mcpPromptsListRequestSchema,
  type McpPrepareRequest,
  mcpRecoverRequestSchema,
  mcpResourceReadRequestSchema,
  mcpResourcesListRequestSchema,
  mcpToolCallRequestSchema,
  type HostDaemonContributedEnvEntry,
} from "@bb/host-daemon-contract";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { extractWWWAuthenticateParams } from "@modelcontextprotocol/sdk/client/auth.js";
import { SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { McpCredentialStore } from "./credentials.js";
import { resolveMcpEnvironment } from "./environment.js";
import {
  McpError,
  mcpAuthorizationChanged,
  mcpAuthorizationInvalid,
  mcpCommandNotFound,
  mcpSessionStale,
  mcpToolUnknown,
} from "./errors.js";
import { McpOAuthCoordinator } from "./oauth.js";
import { createMcpTransport } from "./transport.js";

type ToolCallRequest = z.infer<typeof mcpToolCallRequestSchema>;
type ResourcesListRequest = z.infer<typeof mcpResourcesListRequestSchema>;
type ResourceReadRequest = z.infer<typeof mcpResourceReadRequestSchema>;
type PromptsListRequest = z.infer<typeof mcpPromptsListRequestSchema>;
type PromptGetRequest = z.infer<typeof mcpPromptGetRequestSchema>;
type DisposeRequest = z.infer<typeof mcpDisposeRequestSchema>;
type RecoverRequest = z.infer<typeof mcpRecoverRequestSchema>;
type AuthorizationStartRequest = z.infer<
  typeof mcpAuthorizationStartRequestSchema
>;
type AuthorizationFinishRequest = z.infer<
  typeof mcpAuthorizationFinishRequestSchema
>;
type AuthorizationCancelRequest = z.infer<
  typeof mcpAuthorizationCancelRequestSchema
>;
type AuthorizationDisconnectRequest = z.infer<
  typeof mcpAuthorizationDisconnectRequestSchema
>;

const PREPARATION_TIMEOUT_MS = 15_000;
const CANDIDATE_LEASE_MS = 5 * 60_000;

interface ServerSession {
  client: Client;
  config: McpServerConfig;
  prompts: McpPrompt[];
  promptsStale: boolean;
  protocolVersion: string;
  resources: McpResource[];
  resourcesStale: boolean;
  resourceTemplates: McpResourceTemplate[];
  serverName: string;
  tools: McpTool[];
  transport: Transport;
}

interface SessionRecord {
  activeRequests: Set<AbortController>;
  authorizationIdentity: symbol;
  authorizationHints: Map<
    string,
    { resourceMetadataUrl?: URL; scope?: string }
  >;
  binding: McpSessionBinding;
  callIds: Map<string, "completed" | "unconfirmed">;
  configs: Map<string, McpServerConfig>;
  leaseExpiresAt: number | null;
  leaseTimer: ReturnType<typeof setTimeout> | null;
  preparation: AbortController | null;
  runtimeGeneration: string | null;
  scope: McpSessionScope;
  servers: Map<string, ServerSession>;
  state: "authorization_required" | "preparing" | "ready";
}

export interface McpSessionManagerArgs {
  effectiveEnvironment: (args: {
    contributedEnv: readonly HostDaemonContributedEnvEntry[];
    scope: McpSessionScope;
  }) => NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  hostId: string;
  now?: () => number;
  privateDataDir: string;
}

export interface McpRuntimeBinding {
  binding: McpSessionBinding;
  environmentId: string;
  providerThreadId: string | null;
  runtimeGeneration: string;
  threadId: string;
  workspacePath: string;
}

export class McpSessionManager {
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly oauth: McpOAuthCoordinator;
  private readonly records = new Map<string, SessionRecord>();

  constructor(private readonly args: McpSessionManagerArgs) {
    this.fetch = args.fetch ?? globalThis.fetch;
    this.now = args.now ?? Date.now;
    this.oauth = new McpOAuthCoordinator(
      new McpCredentialStore(args.privateDataDir),
      this.fetch,
      this.now,
    );
  }

  async prepare(
    request: McpPrepareRequest,
    signal: AbortSignal,
  ): Promise<McpPrepareResult> {
    if (signal.aborted) throw mcpSessionStale();
    await this.collectExpiredCandidates();
    if (request.scope.hostId !== this.args.hostId) throw mcpSessionStale();
    const previous = this.records.get(request.preparationId);
    if (previous && !sameScope(previous.scope, request.scope))
      throw mcpSessionStale();
    if (previous) await this.removeRecord(previous);
    const deadline = new AbortController();
    const binding = {
      sessionId: request.preparationId,
      snapshotHash: request.snapshotHash,
    };
    const record: SessionRecord = {
      activeRequests: new Set(),
      authorizationIdentity: Symbol(),
      authorizationHints: new Map(),
      binding,
      callIds: new Map(),
      configs: new Map(Object.entries(request.config.mcpServers)),
      leaseExpiresAt: this.now() + CANDIDATE_LEASE_MS,
      leaseTimer: null,
      preparation: deadline,
      runtimeGeneration: null,
      scope: request.scope,
      servers: new Map(),
      state: "preparing",
    };
    this.records.set(binding.sessionId, record);
    this.scheduleLease(record);
    const contributedEnv = request.contributedEnv.map((entry) =>
      hostDaemonContributedEnvEntrySchema.parse(entry),
    );
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      deadline.abort();
    }, PREPARATION_TIMEOUT_MS);
    const abort = () => deadline.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      await this.oauth.reconcile(
        {
          hostId: request.scope.hostId,
          serverInstanceScope: request.scope.serverInstanceScope,
        },
        Object.entries(request.config.mcpServers).flatMap(
          ([serverName, config]) =>
            config.type === "stdio"
              ? []
              : [
                  {
                    endpoint: endpointIdentity(config.url),
                    hostId: request.scope.hostId,
                    serverInstanceScope: request.scope.serverInstanceScope,
                    serverName,
                  },
                ],
        ),
      );
      const effectiveEnv = this.args.effectiveEnvironment({
        contributedEnv,
        scope: request.scope,
      });
      for (const [serverName, config] of record.configs) {
        const resolved = resolveMcpEnvironment({
          config,
          effectiveEnv,
          serverName,
        });
        record.servers.set(
          serverName,
          await this.connect({
            config,
            env: resolved.env,
            headers: resolved.headers,
            authorizationIdentity: record.authorizationIdentity,
            scope: request.scope,
            serverName,
            signal: deadline.signal,
            snapshotHash: record.binding.snapshotHash,
            workspacePath: request.scope.workspacePath,
          }),
        );
      }
      if (
        deadline.signal.aborted ||
        this.records.get(binding.sessionId) !== record
      )
        throw mcpSessionStale();
      record.preparation = null;
      record.state = "ready";
      return { status: "ready", session: this.preparedSession(record) };
    } catch (error) {
      await this.closeConnections(record);
      if (this.records.get(binding.sessionId) !== record)
        throw mcpSessionStale();
      if (signal.aborted) {
        this.records.delete(binding.sessionId);
        this.clearLease(record);
        record.preparation = null;
        throw mcpSessionStale();
      }
      if (isUnauthorized(error)) {
        if (
          error instanceof ServerPreparationError &&
          error.authorizationHint
        ) {
          record.authorizationHints.set(
            error.serverName,
            error.authorizationHint,
          );
        }
        record.state = "authorization_required";
        record.leaseExpiresAt = this.now() + CANDIDATE_LEASE_MS;
        this.scheduleLease(record);
        return {
          binding,
          challengeId: request.preparationId,
          serverName: serverNameFrom(error),
          status: "authorization_required",
        };
      }
      this.records.delete(binding.sessionId);
      this.clearLease(record);
      record.preparation = null;
      if (timedOut) {
        throw new McpError(
          "mcp_prepare_timeout",
          `MCP server "${serverNameFrom(error)}" did not finish initialization and discovery before the connection timeout. The turn did not start.`,
        );
      }
      if (isCommandNotFound(error))
        throw mcpCommandNotFound(serverNameFrom(error));
      if (
        error instanceof ServerPreparationError &&
        error.causeError instanceof McpError
      ) {
        throw error.causeError;
      }
      if (error instanceof McpError) throw error;
      throw preparationError(serverNameFrom(error), "connection failure");
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    }
  }

  recover(request: RecoverRequest): { session: McpPreparedSession | null } {
    const record = this.findRecord(request.scope, request.binding);
    return {
      session:
        record?.state === "ready" && record.runtimeGeneration
          ? this.preparedSession(record)
          : null,
    };
  }

  async dispose(request: DisposeRequest): Promise<{ disposed: true }> {
    const record = this.findRecord(request.scope, request.binding);
    if (record) await this.removeRecord(record);
    return { disposed: true };
  }

  async callTool(
    request: ToolCallRequest,
    signal: AbortSignal,
  ): Promise<McpCallToolResult> {
    const record = this.requireBoundRecord(request.scope, request.binding);
    const server = this.requireServer(record, request.serverName);
    if (!server.tools.some((tool) => tool.name === request.toolName))
      throw mcpToolUnknown();
    if (record.callIds.has(request.callId))
      throw callUnconfirmed(request.serverName, request.toolName);
    record.callIds.set(request.callId, "unconfirmed");
    try {
      const result = await this.withRequest(record, signal, (requestSignal) =>
        server.client.request(
          {
            method: "tools/call",
            params: { arguments: request.arguments, name: request.toolName },
          },
          mcpCallToolResultSchema,
          { signal: requestSignal },
        ),
      );
      record.callIds.set(request.callId, "completed");
      return result;
    } catch {
      throw callUnconfirmed(request.serverName, request.toolName);
    }
  }

  async listResources(
    request: ResourcesListRequest,
    signal: AbortSignal,
  ): Promise<{
    resources: McpResource[];
    resourceTemplates: McpResourceTemplate[];
  }> {
    const record = this.requireReadyRecord(request.scope, request.binding);
    const server = this.requireServer(record, request.serverName);
    if (server.resourcesStale)
      await this.refreshResources(record, server, signal);
    return {
      resourceTemplates: server.resourceTemplates,
      resources: server.resources,
    };
  }

  async readResource(
    request: ResourceReadRequest,
    signal: AbortSignal,
  ): Promise<McpReadResourceResult> {
    const record = this.requireReadyRecord(request.scope, request.binding);
    const server = this.requireServer(record, request.serverName);
    return this.withRequest(record, signal, (requestSignal) =>
      server.client.request(
        { method: "resources/read", params: { uri: request.uri } },
        mcpReadResourceResultSchema,
        { signal: requestSignal },
      ),
    );
  }

  async listPrompts(
    request: PromptsListRequest,
    signal: AbortSignal,
  ): Promise<{ prompts: McpPrompt[] }> {
    const record = this.requireReadyRecord(request.scope, request.binding);
    const server = this.requireServer(record, request.serverName);
    if (server.promptsStale) await this.refreshPrompts(record, server, signal);
    return { prompts: server.prompts };
  }

  async getPrompt(
    request: PromptGetRequest,
    signal: AbortSignal,
  ): Promise<McpGetPromptResult> {
    const record = this.requireReadyRecord(request.scope, request.binding);
    const server = this.requireServer(record, request.serverName);
    if (!server.prompts.some((prompt) => prompt.name === request.name))
      throw mcpToolUnknown();
    return this.withRequest(record, signal, (requestSignal) =>
      server.client.request(
        {
          method: "prompts/get",
          params: { arguments: request.arguments, name: request.name },
        },
        mcpGetPromptResultSchema,
        { signal: requestSignal },
      ),
    );
  }

  async authorizationStart(
    request: AuthorizationStartRequest,
    signal: AbortSignal,
  ): Promise<{ authorizationUrl: string }> {
    const record = this.requireRecord(request.scope, request.binding);
    if (
      record.state !== "authorization_required" ||
      request.challengeId !== record.binding.sessionId
    )
      throw mcpAuthorizationInvalid();
    const config = record.configs.get(request.serverName);
    if (!config || config.type === "stdio") throw mcpAuthorizationInvalid();
    const started = await this.oauth.start({
      attemptId: request.attemptId,
      endpoint: config.url,
      expiresAt: request.expiresAt,
      oauth: config.oauth,
      resourceMetadataUrl: record.authorizationHints.get(request.serverName)
        ?.resourceMetadataUrl,
      redirectUri: request.redirectUri,
      recordIdentity: record.authorizationIdentity,
      scope: request.scope,
      serverName: request.serverName,
      signal,
      snapshotHash: request.binding.snapshotHash,
      state: request.state,
      scopeHint: record.authorizationHints.get(request.serverName)?.scope,
    });
    record.leaseExpiresAt = Math.max(
      record.leaseExpiresAt ?? 0,
      request.expiresAt,
    );
    this.scheduleLease(record);
    return started;
  }

  async authorizationFinish(
    request: AuthorizationFinishRequest,
    signal: AbortSignal,
  ): Promise<{ authorized: true }> {
    const record = this.requireRecord(request.scope, request.binding);
    const pending = this.oauth.pendingServer(request.attemptId);
    if (record.state !== "authorization_required" || !pending)
      throw mcpAuthorizationChanged();
    const config = record.configs.get(pending.serverName);
    if (
      !config ||
      config.type === "stdio" ||
      endpointIdentity(config.url) !== pending.endpoint
    )
      throw mcpAuthorizationChanged();
    await this.oauth.finish({
      attemptId: request.attemptId,
      code: request.code,
      endpoint: config.url,
      issuer: request.issuer,
      scope: request.scope,
      serverName: pending.serverName,
      signal,
      snapshotHash: request.binding.snapshotHash,
    });
    return { authorized: true };
  }

  async authorizationCancel(
    request: AuthorizationCancelRequest,
  ): Promise<{ cancelled: true }> {
    this.requireRecord(request.scope, request.binding);
    this.oauth.cancel(request.attemptId);
    return { cancelled: true };
  }

  async authorizationDisconnect(
    request: AuthorizationDisconnectRequest,
  ): Promise<{ disconnected: true }> {
    const record = this.requireRecord(request.scope, request.binding);
    const config = record.configs.get(request.serverName);
    if (config && config.type !== "stdio") {
      await this.oauth.disconnect({
        endpoint: config.url,
        scope: request.scope,
        serverName: request.serverName,
      });
      await this.disposeMatching((candidate) => {
        const candidateConfig = candidate.configs.get(request.serverName);
        return (
          candidate.scope.serverInstanceScope ===
            request.scope.serverInstanceScope &&
          candidate.scope.hostId === request.scope.hostId &&
          candidateConfig?.type !== undefined &&
          candidateConfig.type !== "stdio" &&
          endpointIdentity(candidateConfig.url) === endpointIdentity(config.url)
        );
      });
    }
    return { disconnected: true };
  }

  bindThread(args: {
    binding: McpSessionBinding;
    environmentId: string;
    runtimeGeneration: string;
    threadId: string;
    workspacePath: string;
  }): McpRuntimeBinding {
    const record = this.requireReadyRuntimeRecord(args);
    if (record.servers.size !== record.configs.size) throw mcpSessionStale();
    record.runtimeGeneration = args.runtimeGeneration;
    record.leaseExpiresAt = null;
    this.clearLease(record);
    return {
      binding: record.binding,
      environmentId: args.environmentId,
      providerThreadId: null,
      runtimeGeneration: args.runtimeGeneration,
      threadId: args.threadId,
      workspacePath: args.workspacePath,
    };
  }

  cancelRuntimeBinding(binding: McpRuntimeBinding): void {
    const record = this.findRuntimeRecord(binding);
    if (!record) return;
    for (const controller of record.activeRequests) controller.abort();
  }

  async disposeRuntimeBinding(binding: McpRuntimeBinding): Promise<void> {
    const record = this.findRuntimeRecord(binding);
    if (record) await this.removeRecord(record);
  }

  async shutdown(): Promise<void> {
    await this.disposeMatching(() => true);
  }

  private async connect(args: {
    authorizationIdentity: symbol;
    config: McpServerConfig;
    env: Record<string, string>;
    headers: Record<string, string>;
    scope: McpSessionScope;
    serverName: string;
    signal: AbortSignal;
    snapshotHash: string;
    workspacePath: string;
  }): Promise<ServerSession> {
    const headers = { ...args.headers };
    let authorizationHeader:
      | ((signal: AbortSignal) => Promise<string | null>)
      | undefined;
    if (args.config.type !== "stdio") {
      const remoteConfig = args.config;
      const hasStaticAuthorization = Object.keys(headers).some(
        (name) => name.toLowerCase() === "authorization",
      );
      const hasStoredRegistration =
        !hasStaticAuthorization &&
        (await this.oauth.hasRegistration({
          endpoint: remoteConfig.url,
          scope: args.scope,
          serverName: args.serverName,
        }));
      if (remoteConfig.oauth !== null || hasStoredRegistration) {
        for (const name of Object.keys(headers)) {
          if (name.toLowerCase() === "authorization") delete headers[name];
        }
        authorizationHeader = (signal) =>
          this.oauth.authorizationHeader({
            endpoint: remoteConfig.url,
            oauth: remoteConfig.oauth,
            recordIdentity: args.authorizationIdentity,
            scope: args.scope,
            serverName: args.serverName,
            signal,
            snapshotHash: args.snapshotHash,
          });
      }
    }
    if (authorizationHeader) {
      const authorization = await authorizationHeader(args.signal);
      if (authorization) headers.authorization = authorization;
    }
    let authorizationHint:
      | { resourceMetadataUrl?: URL; scope?: string }
      | undefined;
    const transport = createMcpTransport({
      authorizationHeader,
      config: args.config,
      env: args.env,
      fetch: this.fetch,
      headers,
      onUnauthorized: (response) => {
        const hint = extractWWWAuthenticateParams(response);
        authorizationHint = {
          ...(hint.resourceMetadataUrl && isHttpUrl(hint.resourceMetadataUrl)
            ? { resourceMetadataUrl: hint.resourceMetadataUrl }
            : {}),
          ...(hint.scope ? { scope: hint.scope } : {}),
        };
      },
      workspacePath: args.workspacePath,
    });
    const negotiation: { protocolVersion: string | null } = {
      protocolVersion: null,
    };
    const previousSetProtocolVersion = transport.setProtocolVersion;
    transport.setProtocolVersion = (version) => {
      negotiation.protocolVersion = version;
      previousSetProtocolVersion?.call(transport, version);
    };
    const client = new Client(
      { name: "bb", version: "1" },
      { capabilities: {} },
    );
    try {
      await client.connect(transport, {
        signal: args.signal,
        timeout: PREPARATION_TIMEOUT_MS,
      });
      if (negotiation.protocolVersion === null)
        throw preparationError(args.serverName, "invalid protocol response");
      const capabilities = mcpServerCapabilitiesSchema.parse(
        client.getServerCapabilities() ?? {},
      );
      const server: ServerSession = {
        client,
        config: args.config,
        prompts: capabilities.prompts
          ? await listPrompts(client, args.serverName, args.signal)
          : [],
        promptsStale: false,
        protocolVersion: negotiation.protocolVersion,
        resources: capabilities.resources
          ? await listResources(client, args.serverName, args.signal)
          : [],
        resourcesStale: false,
        resourceTemplates: capabilities.resources
          ? await listResourceTemplates(client, args.serverName, args.signal)
          : [],
        serverName: args.serverName,
        tools: capabilities.tools
          ? await listTools(client, args.serverName, args.signal)
          : [],
        transport,
      };
      client.setNotificationHandler(
        ResourceListChangedNotificationSchema,
        () => {
          server.resourcesStale = true;
        },
      );
      client.setNotificationHandler(PromptListChangedNotificationSchema, () => {
        server.promptsStale = true;
      });
      client.setNotificationHandler(
        ToolListChangedNotificationSchema,
        () => undefined,
      );
      return server;
    } catch (error) {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      throw new ServerPreparationError(
        args.serverName,
        error,
        authorizationHint,
      );
    }
  }

  private preparedSession(record: SessionRecord): McpPreparedSession {
    return {
      binding: record.binding,
      catalogs: [...record.servers.values()].map((server) => ({
        capabilities: mcpServerCapabilitiesSchema.parse(
          server.client.getServerCapabilities() ?? {},
        ),
        prompts: server.prompts,
        protocolVersion: server.protocolVersion,
        resourceTemplates: server.resourceTemplates,
        resources: server.resources,
        serverName: server.serverName,
        tools: server.tools,
      })),
    };
  }

  private findRecord(
    scope: McpSessionScope,
    binding: McpSessionBinding,
  ): SessionRecord | null {
    const record = this.records.get(binding.sessionId);
    return record &&
      record.binding.snapshotHash === binding.snapshotHash &&
      sameScope(record.scope, scope)
      ? record
      : null;
  }

  private requireRecord(
    scope: McpSessionScope,
    binding: McpSessionBinding,
  ): SessionRecord {
    const record = this.findRecord(scope, binding);
    if (!record) throw mcpSessionStale();
    return record;
  }

  private requireReadyRecord(
    scope: McpSessionScope,
    binding: McpSessionBinding,
  ): SessionRecord {
    const record = this.requireRecord(scope, binding);
    if (record.state !== "ready") throw mcpSessionStale();
    return record;
  }

  private requireBoundRecord(
    scope: McpSessionScope,
    binding: McpSessionBinding,
  ): SessionRecord {
    const record = this.requireReadyRecord(scope, binding);
    if (!record.runtimeGeneration) throw mcpSessionStale();
    return record;
  }

  private requireReadyRuntimeRecord(args: {
    binding: McpSessionBinding;
    environmentId: string;
    runtimeGeneration: string;
    threadId: string;
    workspacePath: string;
  }): SessionRecord {
    const record = this.records.get(args.binding.sessionId);
    if (
      !record ||
      record.binding.snapshotHash !== args.binding.snapshotHash ||
      record.scope.hostId !== this.args.hostId ||
      record.scope.environmentId !== args.environmentId ||
      record.scope.threadId !== args.threadId ||
      record.scope.workspacePath !== args.workspacePath ||
      record.state !== "ready"
    ) {
      throw mcpSessionStale();
    }
    return record;
  }

  private findRuntimeRecord(binding: McpRuntimeBinding): SessionRecord | null {
    const record = this.records.get(binding.binding.sessionId);
    return record &&
      record.binding.snapshotHash === binding.binding.snapshotHash &&
      record.scope.hostId === this.args.hostId &&
      record.scope.environmentId === binding.environmentId &&
      record.scope.threadId === binding.threadId &&
      record.scope.workspacePath === binding.workspacePath &&
      record.runtimeGeneration === binding.runtimeGeneration
      ? record
      : null;
  }

  private requireServer(
    record: SessionRecord,
    serverName: string,
  ): ServerSession {
    const server = record.servers.get(serverName);
    if (!server) throw mcpToolUnknown();
    return server;
  }

  private async withRequest<T>(
    record: SessionRecord,
    signal: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    record.activeRequests.add(controller);
    try {
      if (signal.aborted) controller.abort(signal.reason);
      return await work(controller.signal);
    } finally {
      signal.removeEventListener("abort", abort);
      record.activeRequests.delete(controller);
    }
  }

  private async refreshResources(
    record: SessionRecord,
    server: ServerSession,
    signal: AbortSignal,
  ): Promise<void> {
    server.resources = await this.withRequest(record, signal, (requestSignal) =>
      listResources(server.client, server.serverName, requestSignal),
    );
    server.resourceTemplates = await this.withRequest(
      record,
      signal,
      (requestSignal) =>
        listResourceTemplates(server.client, server.serverName, requestSignal),
    );
    server.resourcesStale = false;
  }

  private async refreshPrompts(
    record: SessionRecord,
    server: ServerSession,
    signal: AbortSignal,
  ): Promise<void> {
    server.prompts = await this.withRequest(record, signal, (requestSignal) =>
      listPrompts(server.client, server.serverName, requestSignal),
    );
    server.promptsStale = false;
  }

  private async disposeMatching(
    predicate: (record: SessionRecord) => boolean,
  ): Promise<void> {
    await Promise.all(
      [...this.records.values()]
        .filter(predicate)
        .map((record) => this.removeRecord(record)),
    );
  }

  private async removeRecord(record: SessionRecord): Promise<void> {
    this.records.delete(record.binding.sessionId);
    record.preparation?.abort();
    record.preparation = null;
    this.clearLease(record);
    this.oauth.cancelScope(
      record.scope,
      record.binding.snapshotHash,
      record.authorizationIdentity,
    );
    await this.closeConnections(record);
  }

  private async closeConnections(record: SessionRecord): Promise<void> {
    for (const controller of record.activeRequests) controller.abort();
    await Promise.all(
      [...record.servers.values()].map(async (server) => {
        await server.client.close().catch(() => undefined);
        await server.transport.close().catch(() => undefined);
      }),
    );
    record.servers.clear();
  }

  private scheduleLease(record: SessionRecord): void {
    this.clearLease(record);
    if (record.leaseExpiresAt === null) return;
    record.leaseTimer = setTimeout(
      () => {
        if (this.records.get(record.binding.sessionId) === record)
          void this.removeRecord(record);
      },
      Math.max(0, record.leaseExpiresAt - this.now()),
    );
  }

  private clearLease(record: SessionRecord): void {
    if (record.leaseTimer) clearTimeout(record.leaseTimer);
    record.leaseTimer = null;
  }

  private async collectExpiredCandidates(): Promise<void> {
    await Promise.all(
      [...this.records.values()]
        .filter(
          (record) =>
            record.leaseExpiresAt !== null &&
            record.leaseExpiresAt <= this.now(),
        )
        .map((record) => this.removeRecord(record)),
    );
  }
}

async function listTools(
  client: Client,
  serverName: string,
  signal: AbortSignal,
): Promise<McpTool[]> {
  const tools: McpTool[] = [];
  for await (const page of paginate(
    (cursor) =>
      client.request(
        { method: "tools/list", params: cursor ? { cursor } : {} },
        mcpListToolsResultSchema,
        { signal },
      ),
    serverName,
  )) {
    if (page.tools.some((tool) => tool.execution?.taskSupport === "required"))
      throw preparationError(serverName, "unsupported protocol capability");
    tools.push(...page.tools);
  }
  return tools;
}

async function listResources(
  client: Client,
  serverName: string,
  signal: AbortSignal,
): Promise<McpResource[]> {
  const resources: McpResource[] = [];
  for await (const result of paginate(
    (cursor) =>
      client.request(
        { method: "resources/list", params: cursor ? { cursor } : {} },
        mcpListResourcesResultSchema,
        { signal },
      ),
    serverName,
  ))
    resources.push(...result.resources);
  return resources;
}

async function listResourceTemplates(
  client: Client,
  serverName: string,
  signal: AbortSignal,
): Promise<McpResourceTemplate[]> {
  const templates: McpResourceTemplate[] = [];
  for await (const result of paginate(
    (cursor) =>
      client.request(
        {
          method: "resources/templates/list",
          params: cursor ? { cursor } : {},
        },
        mcpListResourceTemplatesResultSchema,
        { signal },
      ),
    serverName,
  ))
    templates.push(...result.resourceTemplates);
  return templates;
}

async function listPrompts(
  client: Client,
  serverName: string,
  signal: AbortSignal,
): Promise<McpPrompt[]> {
  const prompts: McpPrompt[] = [];
  for await (const result of paginate(
    (cursor) =>
      client.request(
        { method: "prompts/list", params: cursor ? { cursor } : {} },
        mcpListPromptsResultSchema,
        { signal },
      ),
    serverName,
  ))
    prompts.push(...result.prompts);
  return prompts;
}

async function* paginate<T extends { nextCursor?: string }>(
  request: (cursor: string | undefined) => Promise<T>,
  serverName: string,
): AsyncGenerator<T> {
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = await request(cursor);
    yield result;
    cursor = result.nextCursor;
    if (cursor && cursors.has(cursor))
      throw preparationError(serverName, "invalid protocol response");
    if (cursor) cursors.add(cursor);
  } while (cursor);
}

class ServerPreparationError extends Error {
  readonly code: string | undefined;
  readonly status: number | undefined;
  constructor(
    readonly serverName: string,
    cause: unknown,
    readonly authorizationHint?: { resourceMetadataUrl?: URL; scope?: string },
  ) {
    super(cause instanceof Error ? cause.message : "MCP transport failure");
    this.causeError = cause;
    this.code =
      cause instanceof Error &&
      "code" in cause &&
      typeof cause.code === "string"
        ? cause.code
        : undefined;
    this.status =
      cause instanceof StreamableHTTPError || cause instanceof SseError
        ? cause.code
        : cause instanceof Error &&
            "status" in cause &&
            typeof cause.status === "number"
          ? cause.status
          : undefined;
    this.name = cause instanceof Error ? cause.name : "McpTransportError";
  }
  readonly causeError: unknown;
}

function sameScope(left: McpSessionScope, right: McpSessionScope): boolean {
  return (
    left.serverInstanceScope === right.serverInstanceScope &&
    left.hostId === right.hostId &&
    left.environmentId === right.environmentId &&
    left.threadId === right.threadId &&
    left.workspacePath === right.workspacePath
  );
}

function endpointIdentity(endpoint: string): string {
  return new URL(endpoint).href;
}

function isHttpUrl(url: URL): boolean {
  return url.protocol === "http:" || url.protocol === "https:";
}

function serverNameFrom(error: unknown): string {
  return error instanceof ServerPreparationError ? error.serverName : "unknown";
}

function isCommandNotFound(error: unknown): boolean {
  return error instanceof ServerPreparationError && error.code === "ENOENT";
}

function isUnauthorized(error: unknown): boolean {
  return (
    error instanceof ServerPreparationError &&
    (error.name === "UnauthorizedError" || error.status === 401)
  );
}

function preparationError(serverName: string, reason: string): McpError {
  return new McpError(
    "mcp_prepare_failed",
    `MCP server "${serverName}" could not be prepared (${reason}). The turn did not start.`,
  );
}

function callUnconfirmed(serverName: string, toolName: string): McpError {
  return new McpError(
    "mcp_call_unconfirmed",
    `The outcome of MCP tool "${serverName}/${toolName}" is unknown. Do not repeat the action automatically.`,
  );
}
