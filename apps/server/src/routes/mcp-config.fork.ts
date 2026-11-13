import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@bb/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import {
  readMcpConfigText,
  writeMcpConfigText,
} from "../services/mcp/config.js";
import type { AppDeps } from "../types.js";

export function registerMcpConfigRoutes(
  app: Hono,
  deps: { config: Pick<AppDeps["config"], "dataDir"> },
): void {
  const { get, put } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  get(publicApiRoutes.system.mcpConfig, async (context) => {
    try {
      return context.json(await readMcpConfigText(deps.config.dataDir));
    } catch {
      throw new ApiError(
        500,
        "mcp_config_read_failed",
        "Could not read MCP configuration.",
      );
    }
  });
  put(publicApiRoutes.system.updateMcpConfig, async (context, payload) => {
    let result: Awaited<ReturnType<typeof writeMcpConfigText>>;
    try {
      result = await writeMcpConfigText(
        deps.config.dataDir,
        payload.text,
        payload.expectedSha256,
      );
    } catch {
      throw new ApiError(
        500,
        "mcp_config_write_failed",
        "Could not save MCP configuration.",
      );
    }
    if (result.outcome === "invalid")
      throw new ApiError(400, "invalid_mcp_config", result.message);
    if (result.outcome === "conflict")
      throw new ApiError(
        409,
        "mcp_config_conflict",
        "MCP configuration changed. Reload it before saving.",
      );
    return context.json({
      text: result.text,
      sha256: result.sha256,
      validationError: result.validationError,
    });
  });
}
