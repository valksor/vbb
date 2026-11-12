import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseMcpConfig, type McpConfig } from "@bb/config/mcp";

const MCP_CONFIG_FILE_NAME = "mcp.json";

function errorCode(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return "unknown";
}

export async function readMcpConfig(dataDir: string) {
  const path = join(dataDir, MCP_CONFIG_FILE_NAME);
  let text: string | null = null;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) !== "ENOENT")
      throw new Error(
        `Cannot read MCP configuration at ${path} (${errorCode(error)}).`,
      );
  }
  const config: McpConfig =
    text === null ? { mcpServers: {} } : parseMcpConfig(text, path);
  return {
    path,
    config,
    snapshotHash: createHash("sha256")
      .update(JSON.stringify(config))
      .digest("hex"),
  };
}
