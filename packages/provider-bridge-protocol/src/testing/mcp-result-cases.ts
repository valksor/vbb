import { mcpCallToolResultSchema, type McpCallToolResult } from "@bb/domain";

export interface McpToolResultCase {
  name: string;
  result: McpCallToolResult;
}

export function createMcpToolResultCases(): readonly McpToolResultCase[] {
  return [
    {
      name: "empty content",
      result: mcpCallToolResultSchema.parse({ content: [] }),
    },
    {
      name: "text",
      result: mcpCallToolResultSchema.parse({
        content: [{ type: "text", text: "plain text" }],
      }),
    },
    {
      name: "image",
      result: mcpCallToolResultSchema.parse({
        content: [
          { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        ],
      }),
    },
    {
      name: "audio",
      result: mcpCallToolResultSchema.parse({
        content: [{ type: "audio", data: "AAEC", mimeType: "audio/wav" }],
      }),
    },
    {
      name: "structured metadata and annotations",
      result: mcpCallToolResultSchema.parse({
        content: [
          {
            type: "text",
            text: "annotated",
            annotations: { audience: ["assistant"], priority: 0.7 },
            _meta: { item: "metadata" },
          },
        ],
        structuredContent: { accepted: true, nested: { value: 2 } },
        _meta: { result: "metadata" },
      }),
    },
    {
      name: "literal nested structured content and metadata keys",
      result: mcpCallToolResultSchema.parse(
        JSON.parse(`{
          "content": [{"type": "text", "text": "literal metadata"}],
          "structuredContent": {
            "constructor": "structured constructor",
            "__proto__": "structured prototype",
            "nested": {
              "constructor": "nested constructor",
              "__proto__": "nested prototype",
              "whitespace": "  preserve\\t whitespace  "
            }
          },
          "_meta": {
            "constructor": "metadata constructor",
            "__proto__": "metadata prototype",
            "nested": {
              "constructor": "metadata nested constructor",
              "__proto__": "metadata nested prototype",
              "whitespace": "  preserve\\n whitespace  "
            }
          }
        }`) as unknown,
      ),
    },
    {
      name: "resource link without MIME type",
      result: mcpCallToolResultSchema.parse({
        content: [
          {
            type: "resource_link",
            uri: "file:///workspace/report",
            name: "report",
            title: "Report",
            description: "Generated report",
            size: 12,
            annotations: { audience: ["user"] },
            _meta: { linked: true },
          },
        ],
      }),
    },
    {
      name: "embedded text resource",
      result: mcpCallToolResultSchema.parse({
        content: [
          {
            type: "resource",
            resource: {
              uri: "file:///workspace/readme.txt",
              text: "embedded resource text",
              _meta: { encoding: "utf-8" },
            },
            annotations: { priority: 0.5 },
            _meta: { embedded: "text" },
          },
        ],
      }),
    },
    {
      name: "embedded binary resource",
      result: mcpCallToolResultSchema.parse({
        content: [
          {
            type: "resource",
            resource: {
              uri: "file:///workspace/archive.bin",
              blob: "AAEC",
              mimeType: "application/octet-stream",
              _meta: { encoding: "base64" },
            },
            _meta: { embedded: "binary" },
          },
        ],
      }),
    },
    {
      name: "error",
      result: mcpCallToolResultSchema.parse({
        content: [{ type: "audio", data: "AAEC", mimeType: "audio/wav" }],
        isError: true,
      }),
    },
  ];
}
