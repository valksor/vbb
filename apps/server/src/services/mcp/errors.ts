import { ApiError } from "../../errors.js";

export function mcpAuthorizationRequired(serverName: string): ApiError {
  return new ApiError(
    409,
    "mcp_authorization_required",
    `MCP server "${serverName}" requires authorization before the turn can start.`,
  );
}

export function mcpSessionStale(): ApiError {
  return new ApiError(
    409,
    "mcp_session_stale",
    "This MCP session is no longer active. Start a new provider session.",
  );
}

export function mcpToolUnknown(): ApiError {
  return new ApiError(
    404,
    "mcp_tool_unknown",
    "This tool is not available in the active MCP session.",
  );
}

export function mcpToolDenied(serverName: string, toolName: string): ApiError {
  return new ApiError(
    403,
    "mcp_tool_denied",
    `Permission to call MCP tool "${serverName}/${toolName}" was denied.`,
  );
}

export function mcpCallUnconfirmed(
  serverName: string,
  toolName: string,
): ApiError {
  return new ApiError(
    502,
    "mcp_call_unconfirmed",
    `The outcome of MCP tool "${serverName}/${toolName}" is unknown. Do not repeat the action automatically.`,
    false,
  );
}
