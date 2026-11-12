import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { internal_DO_NOT_USE_createMcpToolResultCases as createMcpToolResultCases } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { buildBridgeMcpServer } from "../tool-proxy-mcp.js";

const RESULT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    value: {
      type: "object",
      required: ["verdict", "blockers"],
      properties: {
        verdict: { enum: ["merge", "do-not-merge"] },
        blockers: {
          type: "array",
          items: {
            type: "object",
            required: ["title"],
            properties: { title: { type: "string" } },
          },
        },
      },
    },
  },
  required: ["value"],
  additionalProperties: false,
};

const rawResponseSchema = z.unknown();

const literalArguments = JSON.parse(`{
  "constructor": "root constructor",
  "__proto__": "root prototype",
  "nested": {
    "constructor": "nested constructor",
    "__proto__": "nested prototype",
    "whitespace": "  preserve\\t whitespace  "
  }
}`) as Record<string, unknown>;

async function connect(server: ReturnType<typeof buildBridgeMcpServer>) {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.instance.connect(serverTransport);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

describe("buildBridgeMcpServer", () => {
  it("serves registered JSON schemas verbatim over tools/list", async () => {
    const server = buildBridgeMcpServer(
      [
        {
          name: "bb_workflow_result",
          description: "Return the structured result.",
          inputSchema: RESULT_SCHEMA,
        },
        {
          name: "bb_odd_tool",
          description: "Tool registered with a non-object schema.",
          inputSchema: { type: "string" },
        },
      ],
      async () => ({ content: "unused" }),
    );
    const client = await connect(server);

    const listed = await client.listTools();
    expect(listed.tools).toHaveLength(2);
    expect(listed.tools[0]).toMatchObject({
      name: "bb_workflow_result",
      description: "Return the structured result.",
      inputSchema: RESULT_SCHEMA,
    });
    expect(listed.tools[1]?.inputSchema).toEqual({ type: "object" });
    await client.close();
  });

  it("forwards tool calls with raw arguments and reports errors", async () => {
    const calls: Array<{ toolName: string; args: Record<string, unknown> }> =
      [];
    const server = buildBridgeMcpServer(
      [
        {
          name: "bb_workflow_result",
          description: "Return the structured result.",
          inputSchema: RESULT_SCHEMA,
        },
      ],
      async (toolName, args) => {
        calls.push({ toolName, args });
        return { content: '{"accepted":true}' };
      },
    );
    const client = await connect(server);

    const result = await client.callTool({
      name: "bb_workflow_result",
      arguments: { value: { verdict: "merge", blockers: [] } },
    });
    expect(result).toMatchObject({
      content: [{ type: "text", text: '{"accepted":true}' }],
    });
    expect(result.isError).toBeUndefined();
    expect(calls).toEqual([
      {
        toolName: "bb_workflow_result",
        args: { value: { verdict: "merge", blockers: [] } },
      },
    ]);

    const unknown = await client.callTool({
      name: "bb_missing",
      arguments: {},
    });
    expect(unknown).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "Unknown tool: bb_missing" }],
    });
    await client.close();
  });

  it("forwards literal tool arguments without rewriting them", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const server = buildBridgeMcpServer(
      [
        {
          name: "literal_arguments",
          description: "Preserve literal argument keys.",
          inputSchema: { type: "object" },
        },
      ],
      async (_toolName, arguments_) => {
        calls.push(arguments_);
        return { content: "ok" };
      },
    );
    const client = await connect(server);

    await client.request(
      {
        method: "tools/call",
        params: { name: "literal_arguments", arguments: literalArguments },
      },
      rawResponseSchema,
    );

    expect(calls).toEqual([literalArguments]);
    expect(JSON.stringify(calls[0])).toContain(
      '"__proto__":"nested prototype"',
    );
    expect(JSON.stringify(calls[0])).toContain(
      '"whitespace":"  preserve\\t whitespace  "',
    );
    await client.close();
  });

  it("rejects malformed tool arguments before forwarding", async () => {
    const forwardToolCall = vi.fn(async () => ({ content: "unreachable" }));
    const server = buildBridgeMcpServer(
      [
        {
          name: "literal_arguments",
          description: "Reject malformed argument values.",
          inputSchema: { type: "object" },
        },
      ],
      forwardToolCall,
    );
    const client = await connect(server);

    try {
      await expect(
        client.request(
          {
            method: "tools/call",
            params: { name: "literal_arguments", arguments: [] },
          },
          rawResponseSchema,
        ),
      ).rejects.toThrow();
      expect(forwardToolCall).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it("serves an image-only tool result as an MCP image block", async () => {
    const server = buildBridgeMcpServer(
      [
        {
          name: "browser_screenshot",
          description: "A PNG of the current page.",
          inputSchema: { type: "object" },
        },
      ],
      async () => ({
        content: "",
        contentBlocks: [
          {
            type: "image" as const,
            data: "iVBORw0KGgo=",
            mimeType: "image/png",
          },
        ],
        images: [{ data: "iVBORw0KGgo=", mimeType: "image/png" }],
      }),
    );
    const client = await connect(server);

    const result = await client.callTool({
      name: "browser_screenshot",
      arguments: {},
    });
    expect(result.content).toEqual([
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ]);
    await client.close();
  });

  it.each(createMcpToolResultCases())(
    "returns the complete MCP $name result without projection",
    async ({ name, result }) => {
      const server = buildBridgeMcpServer(
        [
          {
            name: "mcp_result",
            description: "Return the MCP result.",
            inputSchema: { type: "object" },
          },
        ],
        async () => ({ content: "", mcpResult: result }),
      );
      const client = await connect(server);

      const received = await client.request(
        { method: "tools/call", params: { name: "mcp_result", arguments: {} } },
        rawResponseSchema,
      );
      expect(received).toEqual(result);
      if (name === "literal nested structured content and metadata keys") {
        const serialized = JSON.stringify(received);
        expect(serialized).toContain('"constructor":"structured constructor"');
        expect(serialized).toContain('"__proto__":"structured prototype"');
        expect(serialized).toContain('"constructor":"nested constructor"');
        expect(serialized).toContain('"__proto__":"metadata nested prototype"');
        expect(serialized).toContain(
          '"constructor":"metadata nested constructor"',
        );
        expect(serialized).toContain(
          '"whitespace":"  preserve\\t whitespace  "',
        );
        expect(serialized).toContain(
          '"whitespace":"  preserve\\n whitespace  "',
        );
      }
      await client.close();
    },
  );

  it("does not repeat an unsupported successful MCP tool call", async () => {
    let calls = 0;
    const server = buildBridgeMcpServer(
      [
        {
          name: "mcp_result",
          description: "Return the MCP result.",
          inputSchema: { type: "object" },
        },
      ],
      async () => {
        calls += 1;
        return {
          content: "",
          mcpResult: {
            content: [
              { type: "audio" as const, data: "AAEC", mimeType: "audio/wav" },
            ],
          },
        };
      },
    );
    const client = await connect(server);

    await expect(
      client.request(
        { method: "tools/call", params: { name: "mcp_result", arguments: {} } },
        rawResponseSchema,
      ),
    ).resolves.toEqual({
      content: [{ type: "audio", data: "AAEC", mimeType: "audio/wav" }],
    });
    expect(calls).toBe(1);
    await client.close();
  });
});
