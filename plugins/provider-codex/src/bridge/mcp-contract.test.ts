import { internal_DO_NOT_USE_createMcpToolResultCases as createMcpToolResultCases } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { describe, expect, it } from "vitest";
import { projectCodexToolCallResult } from "./bridge.js";

const SUCCESS_NOTICE =
  "The MCP tool completed successfully. BB cannot display part of this result with the selected provider. Do not repeat this action to recover its output.";
const ERROR_NOTICE =
  "BB cannot display part of this MCP error result with the selected provider.";
type McpToolResultCase = ReturnType<typeof createMcpToolResultCases>[number];
type McpContentItem =
  | { type: "audio" }
  | { type: "image" }
  | { type: "resource"; resource: { uri: string } }
  | { type: "resource_link"; uri: string }
  | { type: "text" };

describe("projectCodexToolCallResult", () => {
  it.each(createMcpToolResultCases())(
    "projects MCP $name results to Codex fields",
    ({ result }: McpToolResultCase) => {
      const projected = projectCodexToolCallResult({
        success: result.isError !== true,
        contentItems: [],
        mcpResult: result,
      }) as {
        success: boolean;
        contentItems: Array<{ type: string; text?: string; imageUrl?: string }>;
        mcpResult?: unknown;
      };

      expect(projected.success).toBe(result.isError !== true);
      expect(projected.mcpResult).toBeUndefined();
      if (result.content.length === 0) {
        expect(projected.contentItems).toContainEqual({
          type: "inputText",
          text: 'MCP tool result:\n{"content":[]}',
        });
      }
      if (
        result.content.some((item: McpContentItem) => item.type === "image")
      ) {
        expect(projected.contentItems).toContainEqual(
          expect.objectContaining({
            type: "inputImage",
            imageUrl: "data:image/png;base64,iVBORw0KGgo=",
          }),
        );
      }
      if (result.content.some((item: McpContentItem) => item.type === "text")) {
        expect(projected.contentItems).toContainEqual(
          expect.objectContaining({
            type: "inputText",
            text: expect.any(String),
          }),
        );
      }
      if (
        result.content.some(
          (item: McpContentItem) =>
            item.type !== "text" && item.type !== "image",
        ) ||
        result.structuredContent !== undefined ||
        result._meta !== undefined
      ) {
        expect(projected.contentItems).toContainEqual(
          expect.objectContaining({
            type: "inputText",
            text: result.isError === true ? ERROR_NOTICE : SUCCESS_NOTICE,
          }),
        );
      }
      for (const item of result.content as McpContentItem[]) {
        if (item.type === "resource_link") {
          const text = projected.contentItems
            .filter((contentItem) => contentItem.type === "inputText")
            .map((contentItem) => contentItem.text)
            .join("\n");
          expect(text).toContain(item.uri);
          expect(text).toContain('"mimeType":null');
        }
        if (item.type === "resource") {
          expect(JSON.stringify(projected)).toContain(item.resource.uri);
        }
      }
    },
  );

  it("keeps a successful unsupported result successful after one action", () => {
    let invocations = 0;
    const invoke = () => {
      invocations += 1;
      return projectCodexToolCallResult({
        success: true,
        contentItems: [],
        mcpResult: {
          content: [{ type: "audio", data: "AAEC", mimeType: "audio/wav" }],
        },
      });
    };

    expect(invoke()).toEqual({
      success: true,
      contentItems: [
        {
          type: "inputText",
          text: 'MCP audio result:\n{"mimeType":"audio/wav","byteLength":3}',
        },
        { type: "inputText", text: SUCCESS_NOTICE },
      ],
    });
    expect(invocations).toBe(1);
  });

  it("rejects malformed MCP results without changing a completed success", () => {
    expect(
      projectCodexToolCallResult({
        success: true,
        contentItems: [],
        mcpResult: { content: [{ type: "text" }] },
      }),
    ).toEqual({
      success: true,
      contentItems: [{ type: "inputText", text: "Invalid tool call response" }],
    });
  });

  it("preserves literal metadata keys through the validated MCP boundary", () => {
    const literalMetadata = JSON.parse(
      '{"constructor":"literal","__proto__":"literal"}',
    ) as unknown;
    const projected = projectCodexToolCallResult({
      success: true,
      contentItems: [],
      mcpResult: {
        content: [
          {
            type: "text",
            text: "metadata",
            _meta: literalMetadata,
          },
        ],
        _meta: literalMetadata,
      },
    }) as { contentItems: Array<{ type: string; text?: string }> };

    const text = projected.contentItems
      .map((item) => item.text)
      .filter((value): value is string => value !== undefined)
      .join("\n");
    expect(text).toContain('"constructor":"literal"');
    expect(text).toContain('"__proto__":"literal"');
  });
});
