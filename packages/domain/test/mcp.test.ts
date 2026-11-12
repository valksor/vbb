import { describe, expect, it } from "vitest";
import {
  mcpCallToolResultSchema,
  mcpContextSnapshotSchema,
  mcpJsonObjectSchema,
  mcpPromptSchema,
  mcpResourceSchema,
  mcpResourceTemplateSchema,
  mcpStringRecordSchema,
  mcpToolSchema,
  type McpContextSnapshot,
} from "../src/mcp.js";
import { toolCallResponseSchema } from "../src/provider-types.js";

const resourceSnapshot = {
  version: 1,
  kind: "resource",
  origin: {
    serverName: "fixtures",
    hostId: "host_fixture",
    configSnapshotId: "snapshot_fixture",
  },
  requestedUri: "fixture://binary",
  result: {
    contents: [
      {
        uri: "fixture://binary",
        mimeType: "application/octet-stream",
        blob: "AQID",
        _meta: { binary: true },
      },
    ],
    _meta: { progressToken: "read_fixture", extension: true },
  },
} satisfies McpContextSnapshot;

const promptSnapshot = {
  version: 1,
  kind: "prompt",
  origin: {
    serverName: "fixtures",
    hostId: "host_fixture",
    configSnapshotId: "snapshot_fixture",
  },
  name: "review",
  arguments: { language: "typescript" },
  result: {
    description: "A fixture prompt",
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: "First message",
          annotations: { audience: ["assistant"], priority: 1 },
          _meta: { position: 1 },
        },
      },
      {
        role: "assistant",
        content: {
          type: "image",
          data: "AQID",
          mimeType: "image/png",
          _meta: { position: 2 },
        },
      },
    ],
    _meta: { progressToken: "prompt_fixture", extension: true },
  },
} satisfies McpContextSnapshot;

describe("MCP domain contracts", () => {
  it("retains complete SDK tool result content and metadata", () => {
    const result = {
      content: [
        {
          type: "text",
          text: "Text",
          annotations: { audience: ["user"], priority: 1 },
          _meta: { position: 1 },
        },
        {
          type: "image",
          data: "AQID",
          mimeType: "image/png",
          _meta: { position: 2 },
        },
        {
          type: "audio",
          data: "AQID",
          mimeType: "audio/wav",
          _meta: { position: 3 },
        },
        {
          type: "resource_link",
          uri: "fixture://linked",
          name: "linked",
          title: "Linked",
          description: "A linked resource",
          mimeType: "text/plain",
          size: 4,
          annotations: { audience: ["assistant"] },
          _meta: { position: 4 },
        },
        {
          type: "resource",
          resource: {
            uri: "fixture://embedded",
            text: "Embedded",
            mimeType: "text/plain",
            _meta: { embedded: true },
          },
          _meta: { position: 5 },
        },
      ],
      structuredContent: { value: true },
      isError: false,
      _meta: { progressToken: "tool_fixture", extension: true },
    };

    expect(mcpCallToolResultSchema.parse(result)).toEqual(result);
  });

  it("preserves typed resource and prompt snapshots", () => {
    const parsedResource = mcpContextSnapshotSchema.parse(resourceSnapshot);
    const parsedPrompt = mcpContextSnapshotSchema.parse(promptSnapshot);

    expect(parsedResource).toEqual(resourceSnapshot);
    expect(parsedPrompt).toEqual(promptSnapshot);

    if (parsedResource.kind === "resource") {
      const content = parsedResource.result.contents[0];
      expect(
        content !== undefined && "blob" in content ? content.blob : null,
      ).toBe("AQID");
    }
    if (parsedPrompt.kind === "prompt") {
      expect(
        parsedPrompt.result.messages.map((message) => message.role),
      ).toEqual(["user", "assistant"]);
    }
  });

  it("rejects malformed context snapshots", () => {
    expect(
      mcpContextSnapshotSchema.safeParse({
        ...resourceSnapshot,
        result: { contents: [] },
        unexpected: true,
      }).success,
    ).toBe(false);
  });

  it("preserves literal record keys and nested JSON values", () => {
    const jsonObject = JSON.parse(
      '{"__proto__":"literal","constructor":"value","nested":{"__proto__":"nested","space":"  literal  "}}',
    );
    const stringRecord = JSON.parse(
      '{"__proto__":"literal","constructor":"value","space":"  literal  "}',
    );

    const parsedObject = mcpJsonObjectSchema.parse(jsonObject);
    const parsedStrings = mcpStringRecordSchema.parse(stringRecord);
    const nested = mcpJsonObjectSchema.parse(parsedObject.nested);
    const parsedSnapshot = mcpContextSnapshotSchema.parse({
      ...promptSnapshot,
      arguments: stringRecord,
    });

    expect(parsedObject).toBe(jsonObject);
    expect(parsedStrings).toBe(stringRecord);
    expect(Object.hasOwn(parsedObject, "__proto__")).toBe(true);
    expect(Object.hasOwn(nested, "__proto__")).toBe(true);
    expect(nested.space).toBe("  literal  ");
    expect(Object.hasOwn(parsedStrings, "__proto__")).toBe(true);
    expect(parsedStrings.constructor).toBe("value");
    if (parsedSnapshot.kind === "prompt") {
      expect(parsedSnapshot.arguments).toBe(stringRecord);
      expect(Object.hasOwn(parsedSnapshot.arguments, "__proto__")).toBe(true);
    }
    expect(mcpJsonObjectSchema.safeParse({ invalid: undefined }).success).toBe(
      false,
    );
    expect(mcpStringRecordSchema.safeParse({ invalid: 1 }).success).toBe(false);
  });

  it("preserves validated MCP result extensions through tool responses and snapshots", () => {
    const toolResult = JSON.parse(
      '{"content":[{"type":"text","text":"  tool result  ","annotations":{"audience":["assistant"],"__proto__":"annotation-proto","constructor":"annotation-constructor","nested":{"space":"  annotation nested  "}},"_meta":{"__proto__":"content-meta-proto","constructor":"content-meta-constructor","nested":{"space":"  content meta nested  "}}}],"structuredContent":{"__proto__":"structured-proto","constructor":"structured-constructor","nested":{"space":"  structured nested  "}},"_meta":{"__proto__":"tool-meta-proto","constructor":"tool-meta-constructor","nested":{"space":"  tool meta nested  "}}}',
    );
    const resourceSnapshotWithExtensions = JSON.parse(
      '{"version":1,"kind":"resource","origin":{"serverName":"fixtures","hostId":"host_fixture","configSnapshotId":"snapshot_fixture"},"requestedUri":"fixture://resource","result":{"contents":[{"uri":"fixture://resource","mimeType":"text/plain","text":"  resource result  ","_meta":{"__proto__":"resource-meta-proto","constructor":"resource-meta-constructor","nested":{"space":"  resource meta nested  "}}}],"_meta":{"__proto__":"read-meta-proto","constructor":"read-meta-constructor","nested":{"space":"  read meta nested  "}}}}',
    );
    const promptSnapshotWithExtensions = JSON.parse(
      '{"version":1,"kind":"prompt","origin":{"serverName":"fixtures","hostId":"host_fixture","configSnapshotId":"snapshot_fixture"},"name":"fixture-prompt","arguments":{"__proto__":"argument-proto","constructor":"argument-constructor","subject":"  prompt subject  "},"result":{"messages":[{"role":"user","content":{"type":"text","text":"  prompt result  ","annotations":{"audience":["user"],"__proto__":"prompt-annotation-proto","constructor":"prompt-annotation-constructor","nested":{"space":"  prompt annotation nested  "}},"_meta":{"__proto__":"prompt-content-meta-proto","constructor":"prompt-content-meta-constructor","nested":{"space":"  prompt content meta nested  "}}}}],"_meta":{"__proto__":"prompt-meta-proto","constructor":"prompt-meta-constructor","nested":{"space":"  prompt meta nested  "}}}}',
    );

    const parsedTool = mcpCallToolResultSchema.parse(toolResult);
    const parsedResponse = toolCallResponseSchema.parse({
      contentItems: [],
      mcpResult: toolResult,
      success: true,
    });
    const parsedResource = mcpContextSnapshotSchema.parse(
      resourceSnapshotWithExtensions,
    );
    const parsedPrompt = mcpContextSnapshotSchema.parse(
      promptSnapshotWithExtensions,
    );
    const defaultedTool = mcpCallToolResultSchema.parse(
      JSON.parse(
        '{"structuredContent":{"__proto__":"default-structured-proto","constructor":"default-structured-constructor"}}',
      ),
    );
    const undefinedContentTool = JSON.parse(
      '{"content":null,"structuredContent":{"__proto__":"undefined-structured-proto","constructor":"undefined-structured-constructor"}}',
    );
    undefinedContentTool.content = undefined;
    const explicitEmptyTool = JSON.parse(
      '{"content":[],"structuredContent":{"__proto__":"empty-structured-proto","constructor":"empty-structured-constructor"}}',
    );
    const parsedUndefinedContent =
      mcpCallToolResultSchema.parse(undefinedContentTool);
    const parsedExplicitEmpty =
      mcpCallToolResultSchema.parse(explicitEmptyTool);
    const toolCatalog = JSON.parse(
      '{"name":"fixture-tool","inputSchema":{"type":"object","properties":{"__proto__":{"type":"string","description":"  proto argument  "},"constructor":{"type":"number","minimum":1}},"__proto__":"tool-schema-proto","constructor":"tool-schema-constructor"},"__proto__":"tool-proto","constructor":"tool-constructor"}',
    );
    const resourceCatalog = JSON.parse(
      '{"uri":"fixture://resource","name":"fixture-resource","__proto__":"resource-proto","constructor":"resource-constructor"}',
    );
    const templateCatalog = JSON.parse(
      '{"name":"fixture-template","uriTemplate":"fixture://{name}","__proto__":"template-proto","constructor":"template-constructor"}',
    );
    const promptCatalog = JSON.parse(
      '{"name":"fixture-prompt","__proto__":"prompt-proto","constructor":"prompt-constructor"}',
    );

    expect(parsedTool).toBe(toolResult);
    expect(JSON.stringify(parsedTool)).toBe(JSON.stringify(toolResult));
    expect(JSON.stringify(parsedResponse.mcpResult)).toBe(
      JSON.stringify(toolResult),
    );
    expect(JSON.stringify(parsedResource)).toBe(
      JSON.stringify(resourceSnapshotWithExtensions),
    );
    expect(JSON.stringify(parsedPrompt)).toBe(
      JSON.stringify(promptSnapshotWithExtensions),
    );
    expect(JSON.stringify(defaultedTool)).toBe(
      '{"structuredContent":{"__proto__":"default-structured-proto","constructor":"default-structured-constructor"},"content":[]}',
    );
    expect(parsedUndefinedContent).toEqual({
      content: [],
      structuredContent: undefinedContentTool.structuredContent,
    });
    expect(parsedExplicitEmpty).toBe(explicitEmptyTool);
    expect(parsedExplicitEmpty.content).toBe(explicitEmptyTool.content);
    expect(JSON.stringify(mcpToolSchema.parse(toolCatalog))).toBe(
      JSON.stringify(toolCatalog),
    );
    expect(JSON.stringify(mcpResourceSchema.parse(resourceCatalog))).toBe(
      JSON.stringify(resourceCatalog),
    );
    expect(
      JSON.stringify(mcpResourceTemplateSchema.parse(templateCatalog)),
    ).toBe(JSON.stringify(templateCatalog));
    expect(JSON.stringify(mcpPromptSchema.parse(promptCatalog))).toBe(
      JSON.stringify(promptCatalog),
    );
    expect(mcpToolSchema.safeParse({ name: "invalid" }).success).toBe(false);
    expect(
      mcpCallToolResultSchema.safeParse({
        content: [{ type: "text" }],
      }).success,
    ).toBe(false);
  });
});
