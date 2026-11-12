import type { McpOAuthConfig } from "@bb/config/mcp";
import type { McpSessionScope } from "@bb/domain";
import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  OAuthClientInformationSchema,
  OAuthClientMetadataSchema,
  type OAuthClientInformationMixed,
  type OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { runInSerialLane } from "../serial-lane.js";
import {
  credentialKey,
  McpCredentialStore,
  type McpCredentialOwner,
  type McpEndpointIdentity,
  type McpStoredCredentials,
} from "./credentials.js";
import {
  mcpAuthorizationChanged,
  mcpAuthorizationExpired,
  mcpAuthorizationInvalid,
} from "./errors.js";

export interface McpOAuthStartArgs {
  scope: McpSessionScope;
  serverName: string;
  endpoint: string;
  oauth: McpOAuthConfig | null;
  attemptId: string;
  state: string;
  redirectUri: string;
  expiresAt: number;
  snapshotHash: string;
  signal: AbortSignal;
  recordIdentity?: symbol;
  resourceMetadataUrl?: URL;
  scopeHint?: string;
}

export interface McpOAuthFinishArgs {
  scope: McpSessionScope;
  serverName: string;
  endpoint: string;
  attemptId: string;
  code: string;
  issuer: string | null;
  snapshotHash: string;
  signal: AbortSignal;
}

interface PendingAttempt {
  scope: McpSessionScope;
  serverName: string;
  endpoint: string;
  snapshotHash: string;
  issuer: string;
  clientInformation: OAuthClientInformationMixed;
  clientIdentity: string;
  redirectUri: string;
  expiresAt: number;
  codeVerifier: string;
  authorizationServerMetadata: Awaited<
    ReturnType<typeof discoverOAuthServerInfo>
  >["authorizationServerMetadata"];
  expiryTimer: ReturnType<typeof setTimeout>;
  generation: number;
  recordIdentity: symbol | null;
}

interface OAuthOperation {
  allowed: boolean;
  cancelled: boolean;
  endpoint: string;
  generation: number;
  recordIdentity: symbol | null;
  scope: McpSessionScope;
  serverName: string;
  snapshotHash: string | null;
}

export class McpOAuthCoordinator {
  private readonly configuredEndpoints = new Map<string, Set<string>>();
  private readonly generations = new Map<string, number>();
  private readonly mutationLanes = new Map<string, Promise<void>>();
  private readonly operations = new Set<OAuthOperation>();
  private readonly pending = new Map<string, PendingAttempt>();
  private readonly refreshLanes = new Map<string, Promise<void>>();

  constructor(
    private readonly credentials: McpCredentialStore,
    private readonly fetch: typeof globalThis.fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async start(args: McpOAuthStartArgs): Promise<{ authorizationUrl: string }> {
    const endpoint = new URL(args.endpoint).href;
    const operation = this.begin(
      args.scope,
      args.serverName,
      endpoint,
      args.snapshotHash,
      args.recordIdentity,
    );
    try {
      if (!this.isCurrent(operation)) throw mcpAuthorizationInvalid();
      let discovered: Awaited<ReturnType<typeof discoverOAuthServerInfo>>;
      try {
        discovered = await discoverOAuthServerInfo(endpoint, {
          fetchFn: this.fetchFor(args.signal),
          ...(args.resourceMetadataUrl
            ? { resourceMetadataUrl: args.resourceMetadataUrl }
            : {}),
        });
      } catch {
        throw mcpAuthorizationInvalid();
      }
      const metadata = discovered.authorizationServerMetadata;
      if (!metadata) throw mcpAuthorizationInvalid();
      let issuer: string;
      let clientInformation: OAuthClientInformationMixed | null;
      let started: Awaited<ReturnType<typeof startAuthorization>>;
      try {
        const issuerUrl = new URL(discovered.authorizationServerUrl);
        if (!isHttpUrl(issuerUrl)) throw new Error();
        issuer = issuerUrl.href;
        clientInformation = await this.clientInformation({
          endpoint,
          issuer,
          oauth: args.oauth,
          redirectUri: args.redirectUri,
          scope: args.scope,
          serverName: args.serverName,
          signal: args.signal,
          metadata,
          operation,
        });
        if (!clientInformation || !this.isCurrent(operation)) throw new Error();
        started = await startAuthorization(issuer, {
          clientInformation,
          metadata,
          redirectUrl: args.redirectUri,
          resource: endpoint,
          scope: args.scopeHint ?? args.oauth?.scopes.join(" "),
          state: args.state,
        });
        if (!isHttpUrl(started.authorizationUrl) || !this.isCurrent(operation))
          throw new Error();
      } catch {
        throw mcpAuthorizationInvalid();
      }
      this.cancel(args.attemptId);
      const expiresIn = Math.max(0, args.expiresAt - this.now());
      const expiryTimer = setTimeout(
        () => this.cancel(args.attemptId),
        expiresIn,
      );
      this.pending.set(args.attemptId, {
        authorizationServerMetadata: metadata,
        clientIdentity: clientInformation.client_id,
        clientInformation,
        codeVerifier: started.codeVerifier,
        endpoint,
        expiresAt: args.expiresAt,
        expiryTimer,
        generation: operation.generation,
        issuer,
        redirectUri: args.redirectUri,
        scope: args.scope,
        serverName: args.serverName,
        snapshotHash: args.snapshotHash,
        recordIdentity: args.recordIdentity ?? null,
      });
      return { authorizationUrl: started.authorizationUrl.href };
    } finally {
      this.end(operation);
    }
  }

  pendingServer(
    attemptId: string,
  ): { endpoint: string; serverName: string } | null {
    const pending = this.pending.get(attemptId);
    return pending
      ? { endpoint: pending.endpoint, serverName: pending.serverName }
      : null;
  }

  async finish(args: McpOAuthFinishArgs): Promise<void> {
    const pending = this.takePending(args.attemptId);
    if (!pending) throw mcpAuthorizationInvalid();
    if (pending.expiresAt <= this.now()) throw mcpAuthorizationExpired();
    if (
      !sameScope(pending.scope, args.scope) ||
      pending.snapshotHash !== args.snapshotHash ||
      pending.serverName !== args.serverName ||
      pending.endpoint !== new URL(args.endpoint).href
    ) {
      throw mcpAuthorizationChanged();
    }
    if (args.issuer !== null && new URL(args.issuer).href !== pending.issuer) {
      throw mcpAuthorizationChanged();
    }
    const operation = this.resume(
      pending.scope,
      pending.serverName,
      pending.endpoint,
      pending.generation,
      pending.snapshotHash,
      pending.recordIdentity,
    );
    try {
      let tokens: OAuthTokens;
      tokens = await exchangeAuthorization(pending.issuer, {
        authorizationCode: args.code,
        clientInformation: pending.clientInformation,
        codeVerifier: pending.codeVerifier,
        fetchFn: this.fetchFor(args.signal),
        metadata: pending.authorizationServerMetadata,
        redirectUri: pending.redirectUri,
        resource: pending.endpoint,
      });
      const installed = await this.install(operation, () =>
        this.credentials.write(
          credentialKey(
            pending.scope,
            pending.serverName,
            pending.endpoint,
            pending.issuer,
            pending.clientIdentity,
          ),
          storedCredentials(
            pending.issuer,
            pending.clientInformation,
            tokens,
            this.now,
          ),
        ),
      );
      if (!installed) throw mcpAuthorizationInvalid();
    } catch {
      throw mcpAuthorizationInvalid();
    } finally {
      this.end(operation);
    }
  }

  cancel(attemptId: string): void {
    const pending = this.pending.get(attemptId);
    if (!pending) return;
    clearTimeout(pending.expiryTimer);
    this.pending.delete(attemptId);
  }

  cancelScope(
    scope: McpSessionScope,
    snapshotHash: string,
    recordIdentity?: symbol,
  ): void {
    for (const [attemptId, pending] of this.pending) {
      if (
        sameScope(pending.scope, scope) &&
        pending.snapshotHash === snapshotHash &&
        (recordIdentity === undefined ||
          pending.recordIdentity === recordIdentity)
      ) {
        this.cancel(attemptId);
      }
    }
    for (const operation of this.operations) {
      if (
        sameScope(operation.scope, scope) &&
        (operation.snapshotHash === null ||
          operation.snapshotHash === snapshotHash) &&
        (recordIdentity === undefined ||
          operation.recordIdentity === recordIdentity)
      )
        operation.cancelled = true;
    }
  }

  async disconnect(args: {
    scope: McpSessionScope;
    serverName: string;
    endpoint: string;
  }): Promise<void> {
    const endpoint = new URL(args.endpoint).href;
    this.invalidate(args.scope, args.serverName, endpoint);
    await this.mutate(args.scope, args.serverName, endpoint, () =>
      this.credentials.removeEndpoint({
        endpoint,
        hostId: args.scope.hostId,
        serverInstanceScope: args.scope.serverInstanceScope,
        serverName: args.serverName,
      }),
    );
  }

  async reconcile(
    owner: McpCredentialOwner,
    configuredEndpoints: readonly McpEndpointIdentity[],
  ): Promise<void> {
    const configured = new Set(
      configuredEndpoints.map((entry) =>
        endpointKey(owner, entry.serverName, entry.endpoint),
      ),
    );
    this.configuredEndpoints.set(ownerKey(owner), configured);
    for (const operation of this.operations) {
      if (
        sameOwner(operation.scope, owner) &&
        !configured.has(
          endpointKey(
            operation.scope,
            operation.serverName,
            operation.endpoint,
          ),
        )
      ) {
        this.invalidate(
          operation.scope,
          operation.serverName,
          operation.endpoint,
        );
      }
    }
    for (const [attemptId, pending] of this.pending) {
      if (
        sameOwner(pending.scope, owner) &&
        !configured.has(
          endpointKey(owner, pending.serverName, pending.endpoint),
        )
      ) {
        this.cancel(attemptId);
      }
    }
    await this.credentials.reconcile(owner, configuredEndpoints);
  }

  async hasRegistration(args: {
    scope: McpSessionScope;
    serverName: string;
    endpoint: string;
  }): Promise<boolean> {
    return (
      (await this.credentials.find({
        endpoint: new URL(args.endpoint).href,
        hostId: args.scope.hostId,
        serverInstanceScope: args.scope.serverInstanceScope,
        serverName: args.serverName,
      })) !== null
    );
  }

  async authorizationHeader(args: {
    scope: McpSessionScope;
    serverName: string;
    endpoint: string;
    signal: AbortSignal;
    oauth?: McpOAuthConfig | null;
    recordIdentity?: symbol;
    snapshotHash?: string;
  }): Promise<string | null> {
    const endpoint = new URL(args.endpoint).href;
    const operation = this.begin(
      args.scope,
      args.serverName,
      endpoint,
      args.snapshotHash,
      args.recordIdentity,
    );
    try {
      if (!this.isCurrent(operation)) return null;
      const discovered = await discoverOAuthServerInfo(endpoint, {
        fetchFn: this.fetchFor(args.signal),
      });
      if (!discovered.authorizationServerMetadata || !this.isCurrent(operation))
        return null;
      const issuer = new URL(discovered.authorizationServerUrl).href;
      const configuredClientIdentity = clientIdentity(args.oauth ?? null);
      if (configuredClientIdentity) {
        await this.credentials.removeOtherClientIdentities(
          {
            endpoint,
            hostId: args.scope.hostId,
            issuer,
            serverInstanceScope: args.scope.serverInstanceScope,
            serverName: args.serverName,
          },
          configuredClientIdentity,
        );
      }
      const stored = await this.credentials.find({
        ...(configuredClientIdentity
          ? { clientIdentity: configuredClientIdentity }
          : {}),
        endpoint,
        hostId: args.scope.hostId,
        issuer,
        serverInstanceScope: args.scope.serverInstanceScope,
        serverName: args.serverName,
      });
      if (
        !stored ||
        stored.value.issuer !== issuer ||
        stored.key.issuer !== issuer
      )
        return null;
      const header = await runInSerialLane(
        this.refreshLanes,
        JSON.stringify(stored.key),
        async () => {
          if (!this.isCurrent(operation)) return null;
          const current = await this.credentials.read(stored.key);
          if (!current?.tokens) return null;
          if (
            current.expiresAt === null ||
            current.expiresAt > this.now() + 30_000
          ) {
            return `${current.tokens.token_type} ${current.tokens.access_token}`;
          }
          if (!current.tokens.refresh_token) return null;
          try {
            const tokens = await refreshAuthorization(issuer, {
              clientInformation: current.clientInformation,
              fetchFn: this.fetchFor(args.signal),
              refreshToken: current.tokens.refresh_token,
              resource: endpoint,
            });
            if (
              !(await this.install(operation, () =>
                this.credentials.write(
                  stored.key,
                  storedCredentials(
                    issuer,
                    current.clientInformation,
                    tokens,
                    this.now,
                  ),
                ),
              ))
            )
              return null;
            return `${tokens.token_type} ${tokens.access_token}`;
          } catch {
            await this.mutate(
              operation.scope,
              operation.serverName,
              operation.endpoint,
              async () => {
                if (this.isCurrent(operation))
                  await this.credentials.remove(stored.key);
              },
            );
            return null;
          }
        },
      );
      return header;
    } finally {
      this.end(operation);
    }
  }

  private async clientInformation(args: {
    scope: McpSessionScope;
    serverName: string;
    endpoint: string;
    issuer: string;
    oauth: McpOAuthConfig | null;
    redirectUri: string;
    signal: AbortSignal;
    metadata: NonNullable<
      Awaited<
        ReturnType<typeof discoverOAuthServerInfo>
      >["authorizationServerMetadata"]
    >;
    operation: OAuthOperation;
  }): Promise<OAuthClientInformationMixed | null> {
    const configuredClientIdentity = clientIdentity(args.oauth);
    if (configuredClientIdentity) {
      await this.credentials.removeOtherClientIdentities(
        {
          endpoint: args.endpoint,
          hostId: args.scope.hostId,
          issuer: args.issuer,
          serverInstanceScope: args.scope.serverInstanceScope,
          serverName: args.serverName,
        },
        configuredClientIdentity,
      );
    }
    const existing = await this.credentials.find({
      ...(configuredClientIdentity
        ? { clientIdentity: configuredClientIdentity }
        : {}),
      endpoint: args.endpoint,
      hostId: args.scope.hostId,
      issuer: args.issuer,
      serverInstanceScope: args.scope.serverInstanceScope,
      serverName: args.serverName,
    });
    if (existing?.value.issuer === args.issuer)
      return existing.value.clientInformation;
    const explicitClientId = configuredClientIdentity;
    const clientInformation = explicitClientId
      ? OAuthClientInformationSchema.parse({
          ...(args.oauth?.clientSecret
            ? { client_secret: args.oauth.clientSecret }
            : {}),
          client_id: explicitClientId,
          issuer: args.issuer,
        })
      : await registerClient(args.issuer, {
          clientMetadata: clientMetadata(args.redirectUri, args.oauth),
          fetchFn: this.fetchFor(args.signal),
          metadata: args.metadata,
          scope: args.oauth?.scopes.join(" "),
        });
    if (
      !(await this.install(args.operation, () =>
        this.credentials.write(
          credentialKey(
            args.scope,
            args.serverName,
            args.endpoint,
            args.issuer,
            clientInformation.client_id,
          ),
          {
            clientInformation,
            expiresAt: null,
            issuer: args.issuer,
            tokens: null,
          },
        ),
      ))
    )
      return null;
    return clientInformation;
  }

  private begin(
    scope: McpSessionScope,
    serverName: string,
    endpoint: string,
    snapshotHash?: string,
    recordIdentity?: symbol,
  ): OAuthOperation {
    const key = endpointKey(scope, serverName, endpoint);
    const configured = this.configuredEndpoints.get(ownerKey(scope));
    const operation: OAuthOperation = {
      allowed: configured === undefined || configured.has(key),
      cancelled: false,
      endpoint,
      generation: this.generation(scope, serverName, endpoint),
      recordIdentity: recordIdentity ?? null,
      scope,
      serverName,
      snapshotHash: snapshotHash ?? null,
    };
    this.operations.add(operation);
    return operation;
  }

  private resume(
    scope: McpSessionScope,
    serverName: string,
    endpoint: string,
    generation: number,
    snapshotHash: string,
    recordIdentity: symbol | null,
  ): OAuthOperation {
    const operation: OAuthOperation = {
      allowed:
        this.configuredEndpoints
          .get(ownerKey(scope))
          ?.has(endpointKey(scope, serverName, endpoint)) ?? true,
      cancelled: false,
      endpoint,
      generation,
      recordIdentity,
      scope,
      serverName,
      snapshotHash,
    };
    this.operations.add(operation);
    return operation;
  }

  private end(operation: OAuthOperation): void {
    this.operations.delete(operation);
  }

  private generation(
    scope: McpSessionScope,
    serverName: string,
    endpoint: string,
  ): number {
    return this.generations.get(endpointKey(scope, serverName, endpoint)) ?? 0;
  }

  private isCurrent(operation: OAuthOperation): boolean {
    return (
      operation.allowed &&
      !operation.cancelled &&
      operation.generation ===
        this.generation(
          operation.scope,
          operation.serverName,
          operation.endpoint,
        )
    );
  }

  private invalidate(
    scope: McpSessionScope,
    serverName: string,
    endpoint: string,
  ): void {
    const key = endpointKey(scope, serverName, endpoint);
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    for (const [attemptId, pending] of this.pending) {
      if (
        sameOwner(pending.scope, scope) &&
        pending.serverName === serverName &&
        pending.endpoint === endpoint
      )
        this.cancel(attemptId);
    }
  }

  private async install(
    operation: OAuthOperation,
    write: () => Promise<void>,
  ): Promise<boolean> {
    return this.mutate(
      operation.scope,
      operation.serverName,
      operation.endpoint,
      async () => {
        if (!this.isCurrent(operation)) return false;
        await write();
        return true;
      },
    );
  }

  private async mutate<T>(
    scope: McpSessionScope,
    serverName: string,
    endpoint: string,
    work: () => Promise<T>,
  ): Promise<T> {
    return runInSerialLane(
      this.mutationLanes,
      endpointKey(scope, serverName, endpoint),
      work,
    );
  }

  private takePending(attemptId: string): PendingAttempt | null {
    const pending = this.pending.get(attemptId) ?? null;
    if (pending) {
      clearTimeout(pending.expiryTimer);
      this.pending.delete(attemptId);
    }
    return pending;
  }

  private fetchFor(signal: AbortSignal): typeof globalThis.fetch {
    return (input, init) =>
      this.fetch(input, { ...init, redirect: "error", signal });
  }
}

function clientMetadata(redirectUri: string, oauth: McpOAuthConfig | null) {
  return OAuthClientMetadataSchema.parse({
    client_name: "BB",
    redirect_uris: [redirectUri],
    scope: oauth?.scopes.join(" "),
  });
}

function clientIdentity(oauth: McpOAuthConfig | null): string | null {
  return oauth?.clientId ?? oauth?.clientMetadataUrl ?? null;
}

function endpointKey(
  owner: McpCredentialOwner,
  serverName: string,
  endpoint: string,
): string {
  return `${owner.serverInstanceScope}\0${owner.hostId}\0${serverName}\0${new URL(endpoint).href}`;
}

function ownerKey(owner: McpCredentialOwner): string {
  return `${owner.serverInstanceScope}\0${owner.hostId}`;
}

function sameOwner(
  left: McpCredentialOwner,
  right: McpCredentialOwner,
): boolean {
  return (
    left.serverInstanceScope === right.serverInstanceScope &&
    left.hostId === right.hostId
  );
}

function isHttpUrl(url: URL): boolean {
  return url.protocol === "http:" || url.protocol === "https:";
}

function storedCredentials(
  issuer: string,
  clientInformation: OAuthClientInformationMixed,
  tokens: OAuthTokens,
  now: () => number,
): McpStoredCredentials {
  return {
    clientInformation,
    expiresAt:
      tokens.expires_in === undefined
        ? null
        : now() + tokens.expires_in * 1_000,
    issuer,
    tokens,
  };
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
