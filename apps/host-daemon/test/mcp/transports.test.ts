import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  JSONRPCMessageSchema,
  type JSONRPCRequest,
  type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createMcpTransport } from "../../src/mcp/transport.js";
import { startHttpFixture, startSseFixture } from "./fixtures.js";

const fixtures: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
});

describe("createMcpTransport", () => {
  it("uses the configured headers while speaking to the streamable HTTP endpoint", async () => {
    const fixture = await startHttpFixture();
    fixtures.push(fixture);
    const transport = createMcpTransport({
      config: {
        headers: { "X-Fixture-Sentinel": "endpoint-only" },
        oauth: null,
        type: "http",
        url: fixture.url,
      },
      env: {},
      fetch,
      headers: { "X-Fixture-Sentinel": "endpoint-only" },
      workspacePath: "/workspace",
    });
    const client = new Client({ name: "fixture-client", version: "1" });
    try {
      await client.connect(transport);
      await expect(client.listTools()).resolves.toMatchObject({
        tools: [{ name: "fixture-tool" }],
      });
      expect(
        fixture
          .requestHeaders()
          .every(
            (headers) => headers.get("x-fixture-sentinel") === "endpoint-only",
          ),
      ).toBe(true);
      expect(fixture.responseStatuses()).toEqual([200, 202, 200]);
    } finally {
      await client.close();
    }
  });

  it("removes an earlier Authorization value when OAuth returns no token", async () => {
    const fixture = await startHttpFixture();
    fixtures.push(fixture);
    const transport = createMcpTransport({
      authorizationHeader: async () => null,
      config: {
        headers: { Authorization: "Static fixture-token" },
        oauth: null,
        type: "http",
        url: fixture.url,
      },
      env: {},
      fetch,
      headers: { Authorization: "Static fixture-token" },
      workspacePath: "/workspace",
    });
    const client = new Client({ name: "fixture-client", version: "1" });
    try {
      await client.connect(transport);
      expect(
        fixture
          .requestHeaders()
          .every((headers) => headers.get("authorization") === null),
      ).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("follows same-origin streamable HTTP redirects with endpoint headers", async () => {
    const fixture = await startHttpFixture({ redirect: "same-origin" });
    fixtures.push(fixture);
    const transport = createMcpTransport({
      config: {
        headers: { "X-Fixture-Sentinel": "endpoint-only" },
        oauth: null,
        type: "http",
        url: fixture.url,
      },
      env: {},
      fetch,
      headers: { "X-Fixture-Sentinel": "endpoint-only" },
      workspacePath: "/workspace",
    });
    const client = new Client({ name: "fixture-client", version: "1" });
    try {
      await client.connect(transport);
      await expect(client.listTools()).resolves.toMatchObject({
        tools: [{ name: "fixture-tool" }],
      });
      expect(
        fixture
          .requestHeaders()
          .every(
            (headers) => headers.get("x-fixture-sentinel") === "endpoint-only",
          ),
      ).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("does not follow foreign streamable HTTP redirects or forward endpoint headers", async () => {
    const fixture = await startHttpFixture({ redirect: "foreign" });
    fixtures.push(fixture);
    const transport = createMcpTransport({
      config: {
        headers: { Authorization: "Bearer endpoint-token" },
        oauth: null,
        type: "http",
        url: fixture.url,
      },
      env: {},
      fetch,
      headers: { Authorization: "Bearer endpoint-token" },
      workspacePath: "/workspace",
    });
    const client = new Client({ name: "fixture-client", version: "1" });
    try {
      await expect(client.connect(transport)).rejects.toThrow("Redirect");
      expect(fixture.foreignRequestHeaders()).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("uses the explicit legacy SSE endpoint", async () => {
    const fixture = await startSseFixture();
    fixtures.push(fixture);
    const transport = createMcpTransport({
      config: { headers: {}, oauth: null, type: "sse", url: fixture.url },
      env: {},
      fetch,
      headers: {},
      workspacePath: "/workspace",
    });
    const client = new Client({ name: "fixture-client", version: "1" });
    try {
      await client.connect(transport);
      await expect(client.listPrompts()).resolves.toMatchObject({
        prompts: [{ name: "fixture-prompt" }],
      });
    } finally {
      await client.close();
    }
  });

  it("rejects a legacy SSE endpoint from another origin", async () => {
    const fixture = await startSseFixture({ foreignEndpoint: true });
    fixtures.push(fixture);
    const transport = createMcpTransport({
      config: { headers: {}, oauth: null, type: "sse", url: fixture.url },
      env: {},
      fetch,
      headers: {},
      workspacePath: "/workspace",
    });
    const client = new Client({ name: "fixture-client", version: "1" });
    try {
      await expect(client.connect(transport)).rejects.toThrow(
        "Endpoint origin does not match connection origin",
      );
    } finally {
      await client.close();
    }
  });

  it("keeps caller SDK request transforms", async () => {
    const transport: Transport = {
      async close() {},
      async send(message) {
        if (!("id" in message) || !("method" in message)) return;
        queueMicrotask(() => {
          transport.onmessage?.({
            id: message.id,
            jsonrpc: "2.0",
            result:
              message.method === "initialize"
                ? {
                    capabilities: {},
                    protocolVersion: "2025-03-26",
                    serverInfo: { name: "fixture", version: "1" },
                  }
                : { value: "raw" },
          });
        });
      },
      async start() {},
    };
    const client = new Client({ name: "fixture-client", version: "1" });
    try {
      await client.connect(transport);
      await expect(
        client.request(
          { method: "resources/read", params: { uri: "fixture://transform" } },
          z.object({ value: z.string() }).transform(({ value }) => ({
            value: `${value}:transformed`,
          })),
        ),
      ).resolves.toEqual({ value: "raw:transformed" });
    } finally {
      await client.close();
    }
  });

  it("preserves JSON-RPC results and normalizes tool content defaults", async () => {
    const envelope = JSON.parse(
      '{"jsonrpc":"2.0","id":1,"result":{"content":[],"_meta":{"__proto__":"envelope-proto","constructor":"envelope-constructor"}}}',
    );
    expect(JSONRPCMessageSchema.parse(envelope)).toBe(envelope);

    const structuredOnly = JSON.parse(
      '{"structuredContent":{"__proto__":"structured-proto","constructor":"structured-constructor"}}',
    );
    const undefinedContent = JSON.parse(
      '{"content":null,"structuredContent":{"__proto__":"undefined-proto","constructor":"undefined-constructor"}}',
    );
    undefinedContent.content = undefined;
    const explicitEmpty = JSON.parse(
      '{"content":[],"structuredContent":{"__proto__":"empty-proto","constructor":"empty-constructor"}}',
    );
    const responses = new Map<
      RequestId,
      (message: { result: unknown }) => void
    >();
    const transport: Transport = {
      async close() {},
      async send(message) {
        if (!("id" in message) || "method" in message || !("result" in message))
          return;
        responses.get(message.id)?.(message);
      },
      async start() {},
    };
    const server = new Server(
      { name: "fixture-server", version: "1" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(CallToolRequestSchema, (request) => {
      if (request.params.name === "undefined") return undefinedContent;
      if (request.params.name === "empty") return explicitEmpty;
      return structuredOnly;
    });
    const request = (message: JSONRPCRequest) =>
      new Promise<{ result: unknown }>((resolve) => {
        responses.set(message.id, resolve);
        transport.onmessage?.(message);
      });

    try {
      await server.connect(transport);
      await request({
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "fixture-client", version: "1" },
          protocolVersion: "2025-03-26",
        },
      });
      transport.onmessage?.({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });

      const omitted = await request({
        id: 2,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: {}, name: "omitted" },
      });
      const undefinedResult = await request({
        id: 3,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: {}, name: "undefined" },
      });
      const empty = await request({
        id: 4,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: {}, name: "empty" },
      });

      expect(omitted.result).toEqual({
        content: [],
        structuredContent: structuredOnly.structuredContent,
      });
      expect(undefinedResult.result).toEqual({
        content: [],
        structuredContent: undefinedContent.structuredContent,
      });
      expect(empty.result).toBe(explicitEmpty);
      expect((empty.result as { content: unknown }).content).toBe(
        explicitEmpty.content,
      );
    } finally {
      await server.close();
    }
  });
});
