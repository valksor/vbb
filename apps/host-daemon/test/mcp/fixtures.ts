import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { once } from "node:events";
import type { McpConfig } from "@bb/config/mcp";
import type { McpSessionBinding, McpSessionScope } from "@bb/domain";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { OAuthClientMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  GetPromptResultSchema,
  GetPromptRequestSchema,
  ListPromptsResultSchema,
  ListPromptsRequestSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesRequestSchema,
  ListResourceTemplatesResultSchema,
  ListToolsResultSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceResultSchema,
  ReadResourceRequestSchema,
  type CallToolResult,
  type GetPromptResult,
  type ListPromptsResult,
  type ListResourcesResult,
  type ListResourceTemplatesResult,
  type ListToolsResult,
  type ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";

export function mcpScope(
  overrides: Partial<McpSessionScope> = {},
): McpSessionScope {
  return {
    environmentId: "environment-1",
    hostId: "host-1",
    serverInstanceScope: "installation-1",
    threadId: "thread-1",
    workspacePath: "/workspace",
    ...overrides,
  };
}

export function mcpBinding(
  overrides: Partial<McpSessionBinding> = {},
): McpSessionBinding {
  return { sessionId: "session-1", snapshotHash: "snapshot-1", ...overrides };
}

export function mcpConfig(overrides: Partial<McpConfig> = {}): McpConfig {
  return {
    mcpServers: {
      fixture: { args: [], command: process.execPath, env: {}, type: "stdio" },
    },
    ...overrides,
  };
}

type FixtureOptions = {
  catalog?: "all" | "prompts" | "resources";
  holdInitialization?: boolean;
  holdToolResponse?: boolean;
  losslessResults?: boolean;
  onToolCall?: () => void;
  oauthMetadata?: boolean;
  resourceMetadataPath?: string;
  requiredScope?: string;
  redirect?: "foreign" | "same-origin";
  repeatCursor?: boolean;
  requiredAuthorization?: string;
};

export async function startHttpFixture(options: FixtureOptions = {}): Promise<{
  close: () => Promise<void>;
  foreignRequestHeaders: () => Headers[];
  initializationObserved: () => Promise<void>;
  registrations: () => number;
  releaseInitialization: () => void;
  requestHeaders: () => Headers[];
  responseStatuses: () => number[];
  tokenRequests: () => number;
  url: string;
}> {
  const headers: Headers[] = [];
  let releaseInitialization!: () => void;
  let observeInitialization!: () => void;
  const initializationGate = new Promise<void>((resolve) => {
    releaseInitialization = resolve;
  });
  const initializationObserved = new Promise<void>((resolve) => {
    observeInitialization = resolve;
  });
  const foreignHeaders: Headers[] = [];
  const responseStatuses: number[] = [];
  let registrations = 0;
  let tokenRequests = 0;
  const foreignServer =
    options.redirect === "foreign"
      ? createServer((request, response) => {
          foreignHeaders.push(toHeaders(request));
          response.writeHead(500).end();
        })
      : null;
  const foreignOrigin = foreignServer ? await listen(foreignServer) : null;
  const server = createServer(async (request, response) => {
    response.once("finish", () => responseStatuses.push(response.statusCode));
    const origin = `http://${request.headers.host}`;
    const url = new URL(request.url ?? "/", origin);
    if (
      (isProtectedResourceMetadata(url.pathname) ||
        url.pathname === options.resourceMetadataPath) &&
      options.oauthMetadata !== false
    )
      return json(response, 200, {
        authorization_servers: [origin],
        resource: `${origin}/mcp`,
      });
    if (
      url.pathname === "/.well-known/oauth-authorization-server" &&
      options.oauthMetadata !== false
    ) {
      return json(response, 200, {
        authorization_endpoint: `${origin}/authorize`,
        grant_types_supported: ["authorization_code", "refresh_token"],
        issuer: origin,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        token_endpoint: `${origin}/token`,
      });
    }
    if (url.pathname === "/register" && request.method === "POST") {
      registrations += 1;
      const registration = OAuthClientMetadataSchema.parse(
        JSON.parse(await textBody(request)),
      );
      return json(response, 201, {
        client_id: `client-${registrations}`,
        redirect_uris: registration.redirect_uris,
      });
    }
    if (url.pathname === "/token" && request.method === "POST") {
      tokenRequests += 1;
      const body = await textBody(request);
      if (body.includes("refresh_token=revoked"))
        return json(response, 400, { error: "invalid_grant" });
      return json(response, 200, {
        access_token: `token-${tokenRequests}`,
        expires_in: 60,
        refresh_token: "rotated",
        token_type: "Bearer",
      });
    }
    if (url.pathname === "/mcp" && options.redirect) {
      response
        .writeHead(307, {
          location:
            options.redirect === "same-origin"
              ? `${origin}/mcp-redirected`
              : `${foreignOrigin}/mcp`,
        })
        .end();
      return;
    }
    if (url.pathname !== "/mcp" && url.pathname !== "/mcp-redirected")
      return response.writeHead(404).end();
    headers.push(toHeaders(request));
    if (
      options.requiredAuthorization &&
      request.headers.authorization !== options.requiredAuthorization
    ) {
      response
        .writeHead(401, {
          "www-authenticate": `Bearer resource_metadata=\"${origin}${options.resourceMetadataPath ?? "/.well-known/oauth-protected-resource"}\"${options.requiredScope ? ` scope=\"${options.requiredScope}\"` : ""}`,
        })
        .end();
      return;
    }
    const mcp = createMcpServer(options);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await mcp.connect(transport);
    const body = await jsonBody(request);
    if (options.holdInitialization && isInitializeRequest(body)) {
      observeInitialization();
      await initializationGate;
    }
    await transport.handleRequest(request, response, body);
  });
  const origin = await listen(server);
  return {
    close: async () => {
      await close(server);
      if (foreignServer) await close(foreignServer);
    },
    foreignRequestHeaders: () => foreignHeaders,
    initializationObserved: () => initializationObserved,
    registrations: () => registrations,
    releaseInitialization: () => releaseInitialization(),
    requestHeaders: () => headers,
    responseStatuses: () => responseStatuses,
    tokenRequests: () => tokenRequests,
    url: `${origin}/mcp`,
  };
}

export async function startSseFixture(
  options: { foreignEndpoint?: boolean; requiredAuthorization?: string } = {},
): Promise<{ close: () => Promise<void>; url: string }> {
  const transports = new Map<string, SSEServerTransport>();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/sse") {
      if (
        options.requiredAuthorization &&
        request.headers.authorization !== options.requiredAuthorization
      ) {
        response.writeHead(401, { "www-authenticate": "Bearer" }).end();
        return;
      }
      if (options.foreignEndpoint) {
        response
          .writeHead(200, { "content-type": "text/event-stream" })
          .end(
            "event: endpoint\ndata: https://foreign.example.test/message\n\n",
          );
        return;
      }
      const transport = new SSEServerTransport("/message", response);
      transports.set(transport.sessionId, transport);
      await createMcpServer().connect(transport);
      return;
    }
    if (request.method === "POST" && url.pathname === "/message") {
      const sessionId = url.searchParams.get("sessionId");
      const transport = sessionId ? transports.get(sessionId) : undefined;
      if (!transport) return response.writeHead(404).end();
      await transport.handlePostMessage(
        request,
        response,
        await jsonBody(request),
      );
      return;
    }
    response.writeHead(404).end();
  });
  const origin = await listen(server);
  return { close: () => close(server), url: `${origin}/sse` };
}

export async function startOAuthFixture(
  options: { revokeRefreshToken?: boolean } = {},
): Promise<{
  close: () => Promise<void>;
  endpoint: string;
  issuer: string;
  registrations: () => number;
  tokenRequests: () => number;
}> {
  let registrations = 0;
  let tokenRequests = 0;
  const server = createServer(async (request, response) => {
    const origin = `http://${request.headers.host}`;
    const url = new URL(request.url ?? "/", origin);
    if (isProtectedResourceMetadata(url.pathname)) {
      return json(response, 200, {
        authorization_servers: [origin],
        resource: `${origin}/mcp`,
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(response, 200, {
        authorization_endpoint: `${origin}/authorize`,
        grant_types_supported: ["authorization_code", "refresh_token"],
        issuer: origin,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        token_endpoint: `${origin}/token`,
      });
    }
    if (url.pathname === "/register" && request.method === "POST") {
      registrations += 1;
      const registration = OAuthClientMetadataSchema.parse(
        JSON.parse(await textBody(request)),
      );
      return json(response, 201, {
        client_id: `client-${registrations}`,
        redirect_uris: registration.redirect_uris,
      });
    }
    if (url.pathname === "/token" && request.method === "POST") {
      tokenRequests += 1;
      const body = await textBody(request);
      if (body.includes("refresh_token=revoked"))
        return json(response, 400, { error: "invalid_grant" });
      return json(response, 200, {
        access_token: `token-${tokenRequests}`,
        expires_in: 60,
        refresh_token: options.revokeRefreshToken ? "revoked" : "rotated",
        token_type: "Bearer",
      });
    }
    response.writeHead(404).end();
  });
  const issuer = await listen(server);
  return {
    close: () => close(server),
    endpoint: `${issuer}/mcp`,
    issuer,
    registrations: () => registrations,
    tokenRequests: () => tokenRequests,
  };
}

function createMcpServer(options: FixtureOptions = {}): McpServer {
  const catalog = options.catalog ?? "all";
  const server = new McpServer(
    { name: "bb-mcp-fixture", version: "1" },
    {
      capabilities: {
        ...(catalog !== "resources" ? { prompts: {} } : {}),
        ...(catalog !== "prompts" ? { resources: {} } : {}),
        ...(catalog === "all" ? { tools: {} } : {}),
      },
    },
  );
  if (catalog === "all") {
    server.setRequestHandler(ListToolsRequestSchema, (request) => {
      if (options.losslessResults)
        return fixtureResult<ListToolsResult>(
          '{"tools":[{"name":"fixture-tool","inputSchema":{"type":"object","properties":{"__proto__":{"type":"string","description":"  proto argument  "},"constructor":{"type":"number","minimum":1}},"__proto__":"tool-schema-proto","constructor":"tool-schema-constructor","nested":{"space":"  tool schema nested  "}},"__proto__":"tool-proto","constructor":"tool-constructor","_meta":{"nested":{"space":"  tool meta nested  "}}}]}',
          ListToolsResultSchema,
        );
      if (request.params?.cursor === "tools-page-2")
        return {
          tools: [{ inputSchema: { type: "object" }, name: "fixture-tool-2" }],
        };
      return {
        nextCursor: options.repeatCursor ? "tools-page-1" : "tools-page-2",
        tools: [{ inputSchema: { type: "object" }, name: "fixture-tool" }],
      };
    });
    server.setRequestHandler(CallToolRequestSchema, (request) => {
      options.onToolCall?.();
      if (options.losslessResults)
        return fixtureResult<CallToolResult>(
          '{"content":[{"type":"text","text":"  tool result  ","annotations":{"audience":["assistant"],"__proto__":"annotation-proto","constructor":"annotation-constructor","nested":{"space":"  annotation nested  "}},"_meta":{"__proto__":"content-meta-proto","constructor":"content-meta-constructor","nested":{"space":"  content meta nested  "}}}],"structuredContent":{"__proto__":"structured-proto","constructor":"structured-constructor","nested":{"space":"  structured nested  "}},"_meta":{"__proto__":"tool-meta-proto","constructor":"tool-meta-constructor","nested":{"space":"  tool meta nested  "}}}',
          CallToolResultSchema,
        );
      if (options.holdToolResponse) {
        return new Promise<{ content: Array<{ text: string; type: "text" }> }>(
          (resolve) => {
            setTimeout(
              () =>
                resolve({
                  content: [
                    {
                      text: JSON.stringify(request.params.arguments),
                      type: "text",
                    },
                  ],
                }),
              100,
            );
          },
        );
      }
      return {
        content: [
          { text: JSON.stringify(request.params.arguments), type: "text" },
        ],
      };
    });
  }
  if (catalog !== "prompts") {
    server.setRequestHandler(ListResourcesRequestSchema, (request) => {
      if (options.losslessResults)
        return fixtureResult<ListResourcesResult>(
          '{"resources":[{"uri":"fixture://resource","name":"fixture-resource","__proto__":"resource-proto","constructor":"resource-constructor","_meta":{"nested":{"space":"  resource catalog nested  "}}}]}',
          ListResourcesResultSchema,
        );
      if (request.params?.cursor === "resources-page-2")
        return {
          resources: [
            { name: "fixture-resource-2", uri: "fixture://resource-2" },
          ],
        };
      return {
        nextCursor: options.repeatCursor
          ? "resources-page-1"
          : "resources-page-2",
        resources: [{ name: "fixture-resource", uri: "fixture://resource" }],
      };
    });
    server.setRequestHandler(ListResourceTemplatesRequestSchema, () =>
      options.losslessResults
        ? fixtureResult<ListResourceTemplatesResult>(
            '{"resourceTemplates":[{"name":"fixture-template","uriTemplate":"fixture://{name}","__proto__":"template-proto","constructor":"template-constructor","_meta":{"nested":{"space":"  template catalog nested  "}}}]}',
            ListResourceTemplatesResultSchema,
          )
        : {
            resourceTemplates: [
              { name: "fixture-template", uriTemplate: "fixture://{name}" },
            ],
          },
    );
    server.setRequestHandler(ReadResourceRequestSchema, (request) =>
      options.losslessResults
        ? fixtureResult<ReadResourceResult>(
            '{"contents":[{"uri":"fixture://resource","mimeType":"text/plain","text":"  resource result  ","_meta":{"__proto__":"resource-meta-proto","constructor":"resource-meta-constructor","nested":{"space":"  resource meta nested  "}}}],"_meta":{"__proto__":"read-meta-proto","constructor":"read-meta-constructor","nested":{"space":"  read meta nested  "}}}',
            ReadResourceResultSchema,
          )
        : { contents: [{ text: request.params.uri, uri: request.params.uri }] },
    );
  }
  if (catalog !== "resources") {
    server.setRequestHandler(ListPromptsRequestSchema, (request) => {
      if (options.losslessResults)
        return fixtureResult<ListPromptsResult>(
          '{"prompts":[{"name":"fixture-prompt","__proto__":"prompt-proto","constructor":"prompt-constructor","_meta":{"nested":{"space":"  prompt catalog nested  "}}}]}',
          ListPromptsResultSchema,
        );
      if (request.params?.cursor === "prompts-page-2")
        return { prompts: [{ name: "fixture-prompt-2" }] };
      return {
        nextCursor: options.repeatCursor ? "prompts-page-1" : "prompts-page-2",
        prompts: [
          {
            arguments: [{ name: "subject", required: true }],
            name: "fixture-prompt",
          },
        ],
      };
    });
    server.setRequestHandler(GetPromptRequestSchema, (request) =>
      options.losslessResults
        ? fixtureResult<GetPromptResult>(
            '{"messages":[{"role":"user","content":{"type":"text","text":"  prompt result  ","annotations":{"audience":["user"],"__proto__":"prompt-annotation-proto","constructor":"prompt-annotation-constructor","nested":{"space":"  prompt annotation nested  "}},"_meta":{"__proto__":"prompt-content-meta-proto","constructor":"prompt-content-meta-constructor","nested":{"space":"  prompt content meta nested  "}}}}],"_meta":{"__proto__":"prompt-meta-proto","constructor":"prompt-meta-constructor","nested":{"space":"  prompt meta nested  "}}}',
            GetPromptResultSchema,
          )
        : {
            messages: [
              {
                content: {
                  text: request.params.arguments?.subject ?? "",
                  type: "text",
                },
                role: "user",
              },
            ],
          },
    );
  }
  return server;
}

function fixtureResult<T>(
  value: string,
  schema: { safeParse: (value: unknown) => { success: boolean } },
): T {
  const parsed: unknown = JSON.parse(value);
  if (!schema.safeParse(parsed).success)
    throw new Error("Invalid fixture result");
  return parsed as T;
}

function isProtectedResourceMetadata(pathname: string): boolean {
  return (
    pathname === "/.well-known/oauth-protected-resource" ||
    pathname === "/.well-known/oauth-protected-resource/mcp" ||
    pathname === "/mcp/.well-known/oauth-protected-resource"
  );
}

function isInitializeRequest(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    !Array.isArray(body) &&
    "method" in body &&
    body.method === "initialize"
  );
}

function toHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === "string") headers.set(name, value);
    if (Array.isArray(value)) headers.set(name, value.join(", "));
  }
  return headers;
}

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Fixture server did not expose a TCP address");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.close();
  await once(server, "close");
}

async function jsonBody(request: IncomingMessage): Promise<unknown> {
  const body = await textBody(request);
  return body.length === 0 ? undefined : JSON.parse(body);
}

async function textBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function json(response: ServerResponse, status: number, body: object): void {
  response
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify(body));
}
