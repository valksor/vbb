import type { McpCallToolResult, ToolCallResponse } from "@bb/domain";
import type { BridgeToolCallContent } from "./bridge-kit/bridge-tool-calls.js";

export const MCP_TOOL_RESULT_SUCCESS_LIMITATION_NOTICE =
  "The MCP tool completed successfully. BB cannot display part of this result with the selected provider. Do not repeat this action to recover its output.";
export const MCP_TOOL_RESULT_ERROR_LIMITATION_NOTICE =
  "BB cannot display part of this MCP error result with the selected provider.";

export interface McpToolResultProjection {
  contentBlocks: BridgeToolCallContent[];
  contentItems: ToolCallResponse["contentItems"];
  success: boolean;
}

function appendText(projection: McpToolResultProjection, text: string): void {
  projection.contentBlocks.push({ type: "text", text });
  projection.contentItems.push({ type: "inputText", text });
}

function base64ByteLength(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((value.length * 3) / 4) - padding);
}

function addMetadata(
  projection: McpToolResultProjection,
  label: string,
  value: unknown,
): void {
  appendText(projection, `${label}\n${JSON.stringify(value)}`);
}

export function projectMcpToolResult(
  result: McpCallToolResult,
): McpToolResultProjection {
  const projection: McpToolResultProjection = {
    contentBlocks: [],
    contentItems: [],
    success: result.isError !== true,
  };
  let incomplete = false;

  for (const item of result.content) {
    if (item.type === "text") {
      appendText(projection, item.text);
      if (item.annotations !== undefined || item._meta !== undefined) {
        addMetadata(projection, "MCP text metadata:", {
          annotations: item.annotations,
          _meta: item._meta,
        });
        incomplete = true;
      }
      continue;
    }
    if (item.type === "image") {
      projection.contentBlocks.push({
        type: "image",
        data: item.data,
        mimeType: item.mimeType,
      });
      projection.contentItems.push({
        type: "inputImage",
        imageUrl: `data:${item.mimeType};base64,${item.data}`,
      });
      if (item.annotations !== undefined || item._meta !== undefined) {
        addMetadata(projection, "MCP image metadata:", {
          annotations: item.annotations,
          _meta: item._meta,
        });
        incomplete = true;
      }
      continue;
    }
    if (item.type === "resource") {
      if ("text" in item.resource) {
        appendText(projection, item.resource.text);
        addMetadata(projection, "MCP embedded text resource:", {
          uri: item.resource.uri,
          mimeType: item.resource.mimeType ?? null,
          annotations: item.annotations ?? null,
          _meta: item._meta ?? null,
          resourceMeta: item.resource._meta ?? null,
        });
      } else {
        addMetadata(projection, "MCP embedded binary resource:", {
          uri: item.resource.uri,
          mimeType: item.resource.mimeType ?? null,
          byteLength: base64ByteLength(item.resource.blob),
          annotations: item.annotations ?? null,
          _meta: item._meta ?? null,
          resourceMeta: item.resource._meta ?? null,
        });
      }
      incomplete = true;
      continue;
    }
    if (item.type === "resource_link") {
      addMetadata(projection, "MCP resource link:", {
        uri: item.uri,
        name: item.name,
        title: item.title ?? null,
        description: item.description ?? null,
        mimeType: item.mimeType ?? null,
        size: item.size ?? null,
        annotations: item.annotations ?? null,
        _meta: item._meta ?? null,
        icons: item.icons ?? [],
      });
      incomplete = true;
      continue;
    }
    if (item.type === "audio") {
      addMetadata(projection, "MCP audio result:", {
        mimeType: item.mimeType,
        byteLength: base64ByteLength(item.data),
        annotations: item.annotations,
        _meta: item._meta,
      });
      incomplete = true;
    }
  }

  if (result.structuredContent !== undefined) {
    addMetadata(
      projection,
      "MCP structured content JSON:",
      result.structuredContent,
    );
    incomplete = true;
  }
  if (result._meta !== undefined) {
    addMetadata(projection, "MCP result metadata:", result._meta);
    incomplete = true;
  }
  if (projection.contentItems.length === 0) {
    addMetadata(projection, "MCP tool result:", { content: [] });
  }
  if (incomplete) {
    appendText(
      projection,
      result.isError === true
        ? MCP_TOOL_RESULT_ERROR_LIMITATION_NOTICE
        : MCP_TOOL_RESULT_SUCCESS_LIMITATION_NOTICE,
    );
  }
  return projection;
}
