import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpCredentialStore } from "../../src/mcp/credentials.js";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(
    paths.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

function key() {
  return {
    clientIdentity: "client-1",
    endpoint: "https://mcp.example.test/mcp",
    hostId: "host-1",
    issuer: "https://issuer.example.test/",
    serverInstanceScope: "installation-1",
    serverName: "fixture",
  };
}

describe("McpCredentialStore", () => {
  it("stores and removes credentials by installation-bound key", async () => {
    const path = await mkdtemp(join(tmpdir(), "bb-mcp-credentials-"));
    paths.push(path);
    const store = new McpCredentialStore(path);
    await store.write(key(), {
      clientInformation: { client_id: "client-1" },
      expiresAt: null,
      issuer: "https://issuer.example.test/",
      tokens: { access_token: "token-sentinel", token_type: "Bearer" },
    });
    expect(await store.read(key())).toMatchObject({
      issuer: "https://issuer.example.test/",
    });
    await store.remove(key());
    await expect(store.read(key())).resolves.toBeNull();
  });

  it("removes credentials for a removed endpoint without retaining other installations", async () => {
    const path = await mkdtemp(join(tmpdir(), "bb-mcp-credentials-"));
    paths.push(path);
    const store = new McpCredentialStore(path);
    await store.write(key(), {
      clientInformation: { client_id: "client-1" },
      expiresAt: null,
      issuer: "https://issuer.example.test/",
      tokens: null,
    });
    const otherKey = {
      ...key(),
      hostId: "host-2",
      serverInstanceScope: "installation-2",
    };
    await store.write(otherKey, {
      clientInformation: { client_id: "client-1" },
      expiresAt: null,
      issuer: "https://issuer.example.test/",
      tokens: null,
    });
    await store.reconcile(
      { hostId: "host-1", serverInstanceScope: "installation-1" },
      [],
    );
    await expect(store.read(key())).resolves.toBeNull();
    await expect(store.read(otherKey)).resolves.toMatchObject({
      issuer: "https://issuer.example.test/",
    });
  });

  it("rejects malformed stored data and creates restricted files", async () => {
    const path = await mkdtemp(join(tmpdir(), "bb-mcp-credentials-"));
    paths.push(path);
    const store = new McpCredentialStore(path);
    await store.write(key(), {
      clientInformation: { client_id: "client-1" },
      expiresAt: null,
      issuer: "https://issuer.example.test/",
      tokens: { access_token: "token-sentinel", token_type: "Bearer" },
    });
    const credentialsDirectory = join(path, "mcp", "credentials");
    const files = await readdir(credentialsDirectory);
    await expect(
      Promise.all(
        files.map(
          async (file) =>
            (await stat(join(credentialsDirectory, file))).mode & 0o777,
        ),
      ),
    ).resolves.toEqual(files.map(() => 0o600));
    const credentialFile = files.find((file) => file !== "index.json");
    if (!credentialFile)
      throw new Error("Credential fixture did not create a credential file");
    await writeFile(
      join(credentialsDirectory, credentialFile),
      '{"tokens":"token-sentinel"}',
      "utf8",
    );
    await expect(store.read(key())).rejects.toThrow(
      "Stored MCP credentials are malformed.",
    );
    await expect(store.read(key())).rejects.not.toThrow("token-sentinel");
  });

  it("serializes index read-modify-write operations for distinct credentials", async () => {
    const path = await mkdtemp(join(tmpdir(), "bb-mcp-credentials-"));
    paths.push(path);
    const store = new McpCredentialStore(path);
    const keys = [
      key(),
      {
        ...key(),
        clientIdentity: "client-2",
        endpoint: "https://mcp.example.test/other",
        serverName: "other",
      },
    ];
    await Promise.all(
      keys.map((entry) =>
        store.write(entry, {
          clientInformation: { client_id: entry.clientIdentity },
          expiresAt: null,
          issuer: "https://issuer.example.test/",
          tokens: null,
        }),
      ),
    );
    await expect(
      Promise.all(keys.map((entry) => store.read(entry))),
    ).resolves.toEqual([
      expect.objectContaining({ clientInformation: { client_id: "client-1" } }),
      expect.objectContaining({ clientInformation: { client_id: "client-2" } }),
    ]);
  });

  it("serializes write, endpoint removal, and reconciliation for one owner", async () => {
    const path = await mkdtemp(join(tmpdir(), "bb-mcp-credentials-"));
    paths.push(path);
    const store = new McpCredentialStore(path);
    const owner = { hostId: "host-1", serverInstanceScope: "installation-1" };
    const other = {
      ...key(),
      hostId: "host-2",
      serverInstanceScope: "installation-2",
    };
    const value = {
      clientInformation: { client_id: "client-1" },
      expiresAt: null,
      issuer: "https://issuer.example.test/",
      tokens: null,
    };
    await store.write(other, value);
    const write = store.write(key(), value);
    const remove = store.removeEndpoint({
      ...owner,
      endpoint: key().endpoint,
      serverName: key().serverName,
    });
    const reconcile = store.reconcile(owner, []);
    await Promise.all([write, remove, reconcile]);
    await expect(store.read(key())).resolves.toBeNull();
    await expect(store.read(other)).resolves.toMatchObject({
      issuer: "https://issuer.example.test/",
    });
  });
});
