import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseMcpConfig, type McpConfig } from "@bb/config/mcp";
import { replaceFile } from "@bb/file-transfer";

const MCP_CONFIG_FILE_NAME = "mcp.json";
const EMPTY_MCP_CONFIG = '{\n  "mcpServers": {}\n}\n';

export async function readMcpConfigText(dataDir: string) {
  const path = join(dataDir, MCP_CONFIG_FILE_NAME);
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { text: EMPTY_MCP_CONFIG, sha256: null, validationError: null };
    }
    throw error;
  }
  const text = bytes.toString("utf8");
  let validationError: string | null = null;
  try {
    parseMcpConfig(text, path);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    validationError = error.message;
  }
  return {
    text,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    validationError,
  };
}

export async function writeMcpConfigText(
  dataDir: string,
  text: string,
  expectedSha256: string | null,
) {
  const path = join(dataDir, MCP_CONFIG_FILE_NAME);
  try {
    parseMcpConfig(text, path);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { outcome: "invalid" as const, message: error.message };
  }
  const result = await replaceFile({
    path,
    contents: Buffer.from(text),
    expectedSha256,
    ...(expectedSha256 === null ? { mode: 0o600 } : {}),
  });
  return result.outcome === "conflict"
    ? result
    : {
        outcome: "written" as const,
        text,
        sha256: result.sha256,
        validationError: null,
      };
}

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
