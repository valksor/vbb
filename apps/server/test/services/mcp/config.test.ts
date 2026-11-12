import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readMcpConfig } from "../../../src/services/mcp/config.js";

const tempDirs: string[] = [];
const sentinel = "credential-sentinel-value";

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "vbb-mcp-config-"));
  tempDirs.push(dataDir);
});

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    await rm(directory, { force: true, recursive: true });
  }
});

describe("readMcpConfig", () => {
  it("uses the configured data directory and returns an empty missing file", async () => {
    const result = await readMcpConfig(dataDir);

    expect(result.path).toBe(join(dataDir, "mcp.json"));
    expect(result.config).toEqual({ mcpServers: {} });
    expect(result.snapshotHash).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("reads valid content and changes the snapshot when configuration changes", async () => {
    const path = join(dataDir, "mcp.json");
    await writeFile(path, '{"mcpServers":{"local":{"command":"mcp"}}}');
    const first = await readMcpConfig(dataDir);
    await writeFile(
      path,
      '{"mcpServers":{"local":{"command":"mcp","args":["--next"]}}}',
    );
    const second = await readMcpConfig(dataDir);

    expect(first.config.mcpServers.local).toMatchObject({ args: [] });
    expect(second.config.mcpServers.local).toMatchObject({ args: ["--next"] });
    expect(second.snapshotHash).not.toBe(first.snapshotHash);
  });

  it("surfaces malformed content without exposing credentials", async () => {
    await writeFile(
      join(dataDir, "mcp.json"),
      `{"mcpServers":{"local":{"command":"${sentinel}"}}`,
    );

    await expect(readMcpConfig(dataDir)).rejects.toThrow(
      `Invalid MCP configuration at ${join(dataDir, "mcp.json")}: invalid JSON.`,
    );
    try {
      await readMcpConfig(dataDir);
    } catch (error) {
      if (error instanceof Error) {
        expect(error.message).not.toContain(sentinel);
      }
    }
  });

  it("fails for non-ENOENT filesystem errors without creating configuration", async () => {
    const nonDirectoryDataDir = join(dataDir, "not-a-directory");
    await writeFile(nonDirectoryDataDir, "not a directory");

    await expect(readMcpConfig(nonDirectoryDataDir)).rejects.toThrow(
      `Cannot read MCP configuration at ${join(nonDirectoryDataDir, "mcp.json")} (ENOTDIR).`,
    );
  });
});
