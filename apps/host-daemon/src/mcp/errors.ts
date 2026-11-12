export class McpError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "McpError";
  }
}

export function mcpEnvironmentMissing(serverName: string, name: string): McpError {
  return new McpError(
    "mcp_environment_missing",
    `MCP server "${serverName}" requires host environment variable "${name}".`,
  );
}

export function mcpCommandNotFound(serverName: string): McpError {
  return new McpError(
    "mcp_command_not_found",
    `MCP server "${serverName}" could not start because its command was not found.`,
  );
}

export function mcpSessionStale(): McpError {
  return new McpError(
    "mcp_session_stale",
    "This MCP session is no longer active. Start a new provider session.",
  );
}

export function mcpToolUnknown(): McpError {
  return new McpError(
    "mcp_tool_unknown",
    "This tool is not available in the active MCP session.",
  );
}

export function mcpAuthorizationExpired(): McpError {
  return new McpError(
    "mcp_authorization_expired",
    "This MCP authorization request expired. Start authorization again.",
  );
}

export function mcpAuthorizationInvalid(): McpError {
  return new McpError(
    "mcp_authorization_invalid",
    "This MCP authorization response is invalid or was already used.",
  );
}

export function mcpAuthorizationChanged(): McpError {
  return new McpError(
    "mcp_authorization_changed",
    "The MCP host, endpoint, or configuration changed. Start authorization again.",
  );
}
