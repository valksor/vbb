import type { McpServerConfig } from "@bb/config/mcp";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createMcpStdioTransport } from "./stdio-transport.js";

export interface CreateMcpTransportArgs {
  config: McpServerConfig;
  workspacePath: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  fetch: typeof globalThis.fetch;
  authorizationHeader?: (signal: AbortSignal) => Promise<string | null>;
  onUnauthorized?: (response: Response) => void;
}

export function createMcpTransport(args: CreateMcpTransportArgs): Transport {
  if (args.config.type === "stdio") {
    return createMcpStdioTransport({
      command: args.config.command,
      args: args.config.args,
      cwd: args.workspacePath,
      env: args.env,
    });
  }
  const url = new URL(args.config.url);
  const headers = new Headers(args.headers);
  const fetch = endpointFetch(
    url,
    headers,
    args.fetch,
    args.authorizationHeader,
    args.onUnauthorized,
  );
  const requestInit = { headers };
  if (args.config.type === "http") {
    return new StreamableHTTPClientTransport(url, {
      fetch,
      redirectPolicy: "same-origin",
      requestInit,
      reconnectionOptions: {
        initialReconnectionDelay: 1_000,
        maxReconnectionDelay: 1_000,
        reconnectionDelayGrowFactor: 1,
        maxRetries: 0,
      },
    });
  }
  return new SSEClientTransport(url, {
    fetch,
    redirectPolicy: "same-origin",
    requestInit,
  });
}

function endpointFetch(
  endpoint: URL,
  configuredHeaders: Headers,
  baseFetch: typeof globalThis.fetch,
  authorizationHeader:
    | ((signal: AbortSignal) => Promise<string | null>)
    | undefined,
  onUnauthorized: ((response: Response) => void) | undefined,
): typeof globalThis.fetch {
  return async (input, init) => {
    const requestUrl = new URL(
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.href
          : input,
    );
    const requestHeaders = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (requestUrl.origin !== endpoint.origin) {
      throw new Error(
        "MCP transport refused a request to an unexpected origin.",
      );
    } else {
      for (const [name, value] of configuredHeaders.entries()) {
        if (!requestHeaders.has(name)) requestHeaders.set(name, value);
      }
      if (authorizationHeader) {
        requestHeaders.delete("authorization");
        const header = await authorizationHeader(
          init?.signal ?? new AbortController().signal,
        );
        if (header) requestHeaders.set("authorization", header);
      }
    }
    const response = await baseFetch(input, {
      ...init,
      headers: requestHeaders,
    });
    if (response.status === 401) onUnauthorized?.(response);
    return response;
  };
}
