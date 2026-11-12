import { createHash } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { deleteSecretFile, writeSecretFile } from "@bb/secret-storage";
import {
  OAuthClientInformationSchema,
  OAuthTokensSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { z } from "zod";
import { runInSerialLane } from "../serial-lane.js";

const credentialsSchema = z
  .object({
    clientInformation: OAuthClientInformationSchema,
    expiresAt: z.number().finite().nullable(),
    issuer: z.string().url(),
    tokens: OAuthTokensSchema.nullable(),
  })
  .strict();

const indexEntrySchema = z
  .object({
    clientIdentity: z.string().min(1),
    endpoint: z.string().url(),
    hostId: z.string().min(1),
    issuer: z.string().url(),
    key: z.string().regex(/^[a-f0-9]{64}$/u),
    serverInstanceScope: z.string().min(1),
    serverName: z.string().min(1),
  })
  .strict();

const indexSchema = z.object({ entries: z.array(indexEntrySchema) }).strict();

export interface McpCredentialKey {
  serverInstanceScope: string;
  hostId: string;
  serverName: string;
  endpoint: string;
  issuer: string;
  clientIdentity: string;
}

export interface McpCredentialOwner {
  serverInstanceScope: string;
  hostId: string;
}

export interface McpEndpointIdentity extends McpCredentialOwner {
  serverName: string;
  endpoint: string;
  clientIdentity?: string;
  issuer?: string;
}

export type McpStoredCredentials = z.infer<typeof credentialsSchema>;

export class McpCredentialStore {
  private readonly indexLanes = new Map<string, Promise<void>>();
  private readonly rootPath: string;

  constructor(privateDataDir: string) {
    this.rootPath = join(privateDataDir, "mcp", "credentials");
  }

  async read(key: McpCredentialKey): Promise<McpStoredCredentials | null> {
    try {
      const parsed: unknown = JSON.parse(
        await readFile(this.filePath(key), "utf8"),
      );
      return credentialsSchema.parse(parsed);
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw new Error("Stored MCP credentials are malformed.");
    }
  }

  async find(
    identity: McpEndpointIdentity,
  ): Promise<{ key: McpCredentialKey; value: McpStoredCredentials } | null> {
    const index = await this.readIndex();
    const entry = index.entries.find(
      (candidate) =>
        candidate.serverInstanceScope === identity.serverInstanceScope &&
        candidate.hostId === identity.hostId &&
        candidate.serverName === identity.serverName &&
        candidate.endpoint === identity.endpoint &&
        (identity.clientIdentity === undefined ||
          candidate.clientIdentity === identity.clientIdentity) &&
        (identity.issuer === undefined || candidate.issuer === identity.issuer),
    );
    if (!entry) return null;
    const key = indexKey(entry);
    const value = await this.read(key);
    if (!value) return null;
    return { key, value };
  }

  async write(
    key: McpCredentialKey,
    value: McpStoredCredentials,
  ): Promise<void> {
    const validated = credentialsSchema.parse(value);
    await this.inIndexLane(async () => {
      await this.ensureRoot();
      await writeSecretFile(this.filePath(key), JSON.stringify(validated));
      const index = await this.readIndex();
      const digest = this.digest(key);
      const entries = index.entries.filter((entry) => entry.key !== digest);
      entries.push({ ...key, key: digest });
      await writeSecretFile(this.indexPath(), JSON.stringify({ entries }));
    });
  }

  async remove(key: McpCredentialKey): Promise<void> {
    await this.inIndexLane(async () => {
      await this.ensureRoot();
      await deleteSecretFile(this.filePath(key));
      const index = await this.readIndex();
      const digest = this.digest(key);
      await writeSecretFile(
        this.indexPath(),
        JSON.stringify({
          entries: index.entries.filter((entry) => entry.key !== digest),
        }),
      );
    });
  }

  async removeEndpoint(identity: McpEndpointIdentity): Promise<void> {
    await this.inIndexLane(async () => {
      await this.ensureRoot();
      const index = await this.readIndex();
      const removed = index.entries.filter(
        (entry) =>
          entry.serverInstanceScope === identity.serverInstanceScope &&
          entry.hostId === identity.hostId &&
          entry.serverName === identity.serverName &&
          entry.endpoint === identity.endpoint &&
          (identity.issuer === undefined || entry.issuer === identity.issuer),
      );
      await Promise.all(
        removed.map((entry) =>
          deleteSecretFile(join(this.rootPath, `${entry.key}.json`)),
        ),
      );
      await writeSecretFile(
        this.indexPath(),
        JSON.stringify({
          entries: index.entries.filter((entry) => !removed.includes(entry)),
        }),
      );
    });
  }

  async removeOtherClientIdentities(
    identity: McpEndpointIdentity,
    clientIdentity: string,
  ): Promise<void> {
    await this.inIndexLane(async () => {
      await this.ensureRoot();
      const index = await this.readIndex();
      const removed = index.entries.filter(
        (entry) =>
          entry.serverInstanceScope === identity.serverInstanceScope &&
          entry.hostId === identity.hostId &&
          entry.serverName === identity.serverName &&
          entry.endpoint === identity.endpoint &&
          (identity.issuer === undefined || entry.issuer === identity.issuer) &&
          entry.clientIdentity !== clientIdentity,
      );
      await Promise.all(
        removed.map((entry) =>
          deleteSecretFile(join(this.rootPath, `${entry.key}.json`)),
        ),
      );
      await writeSecretFile(
        this.indexPath(),
        JSON.stringify({
          entries: index.entries.filter((entry) => !removed.includes(entry)),
        }),
      );
    });
  }

  async reconcile(
    owner: McpCredentialOwner,
    configuredEndpoints: readonly McpEndpointIdentity[],
  ): Promise<void> {
    const configured = new Set(
      configuredEndpoints.map(
        (endpoint) => `${endpoint.serverName}\0${endpoint.endpoint}`,
      ),
    );
    await this.inIndexLane(async () => {
      await this.ensureRoot();
      const index = await this.readIndex();
      const retained: z.infer<typeof indexEntrySchema>[] = [];
      for (const entry of index.entries) {
        const belongsToOwner =
          entry.serverInstanceScope === owner.serverInstanceScope &&
          entry.hostId === owner.hostId;
        if (
          !belongsToOwner ||
          configured.has(`${entry.serverName}\0${entry.endpoint}`)
        ) {
          retained.push(entry);
        } else {
          await deleteSecretFile(join(this.rootPath, `${entry.key}.json`));
        }
      }
      await writeSecretFile(
        this.indexPath(),
        JSON.stringify({ entries: retained }),
      );
    });
  }

  private async inIndexLane<T>(work: () => Promise<T>): Promise<T> {
    return runInSerialLane(this.indexLanes, this.indexPath(), work);
  }

  private digest(key: McpCredentialKey): string {
    return createHash("sha256").update(JSON.stringify(key)).digest("hex");
  }

  private filePath(key: McpCredentialKey): string {
    return join(this.rootPath, `${this.digest(key)}.json`);
  }

  private indexPath(): string {
    return join(this.rootPath, "index.json");
  }

  private async ensureRoot(): Promise<void> {
    await mkdir(this.rootPath, { recursive: true, mode: 0o700 });
    await chmod(this.rootPath, 0o700);
  }

  private async readIndex(): Promise<z.infer<typeof indexSchema>> {
    try {
      const parsed: unknown = JSON.parse(
        await readFile(this.indexPath(), "utf8"),
      );
      return indexSchema.parse(parsed);
    } catch (error) {
      if (isMissingFile(error)) return { entries: [] };
      throw new Error("Stored MCP credential index is malformed.");
    }
  }
}

export function credentialKey(
  scope: McpCredentialOwner,
  serverName: string,
  endpoint: string,
  issuer: string,
  clientIdentity: string,
): McpCredentialKey {
  return {
    clientIdentity,
    endpoint: new URL(endpoint).href,
    hostId: scope.hostId,
    issuer: new URL(issuer).href,
    serverInstanceScope: scope.serverInstanceScope,
    serverName,
  };
}

function indexKey(entry: z.infer<typeof indexEntrySchema>): McpCredentialKey {
  return {
    clientIdentity: entry.clientIdentity,
    endpoint: entry.endpoint,
    hostId: entry.hostId,
    issuer: entry.issuer,
    serverInstanceScope: entry.serverInstanceScope,
    serverName: entry.serverName,
  };
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
