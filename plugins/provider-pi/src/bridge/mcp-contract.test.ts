import { internal_DO_NOT_USE_createMcpToolResultCases as createMcpToolResultCases } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { describe, expect, it } from "vitest";
import { projectPiToolCallResult } from "./rpc-session.js";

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

describe("projectPiToolCallResult", () => {
  it.each(createMcpToolResultCases())(
    "projects MCP $name results to Pi content",
    ({ result }: McpToolResultCase) => {
      const projected = projectPiToolCallResult({
        content: "",
        mcpResult: result,
      });

      expect(projected.isError).toBe(result.isError === true);
      if (result.content.length === 0) {
        expect(projected.content).toContainEqual({
          type: "text",
          text: 'MCP tool result:\n{"content":[]}',
        });
      }
      if (
        result.content.some((item: McpContentItem) => item.type === "image")
      ) {
        expect(projected.content).toContainEqual({
          type: "image",
          data: "iVBORw0KGgo=",
          mimeType: "image/png",
        });
      }
      if (result.content.some((item: McpContentItem) => item.type === "text")) {
        expect(projected.content).toContainEqual(
          expect.objectContaining({ type: "text", text: expect.any(String) }),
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
        expect(projected.content).toContainEqual({
          type: "text",
          text: result.isError === true ? ERROR_NOTICE : SUCCESS_NOTICE,
        });
      }
      for (const item of result.content as McpContentItem[]) {
        if (item.type === "resource_link") {
          const text = projected.content
            .filter((contentItem) => contentItem.type === "text")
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
      return projectPiToolCallResult({
        content: "",
        mcpResult: {
          content: [{ type: "audio", data: "AAEC", mimeType: "audio/wav" }],
        },
      });
    };

    expect(invoke()).toEqual({
      content: [
        {
          type: "text",
          text: 'MCP audio result:\n{"mimeType":"audio/wav","byteLength":3}',
        },
        { type: "text", text: SUCCESS_NOTICE },
      ],
      isError: false,
    });
    expect(invocations).toBe(1);
  });
});
