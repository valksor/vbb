import fs from "node:fs/promises";
import path from "node:path";
import { encodeClientTurnRequestIdNumber, type PromptInput } from "@bb/domain";
import { makeTempDir } from "@bb/test-helpers";
import { describe, expect, it, vi } from "vitest";
import { stagePromptAttachmentGroups } from "../../src/command-handlers/prompt-attachments.js";
import type { FetchProjectAttachment } from "../../src/project-attachments.js";

async function* attachmentContent(
  content: string,
): AsyncGenerator<Uint8Array> {
  yield Buffer.from(content);
}

function stageArgs(args: {
  content: Record<string, string>;
  inputGroups: PromptInput[][];
  rootPath: string;
}) {
  const fetchProjectAttachment = vi.fn<FetchProjectAttachment>(async ({ path }) => ({
    content: attachmentContent(args.content[path] ?? ""),
  }));
  return {
    fetchProjectAttachment,
    inputGroups: args.inputGroups,
    projectId: "project-context",
    requestId: encodeClientTurnRequestIdNumber({ value: 1 }),
    threadId: "thread-context",
    threadStorageRootPath: args.rootPath,
  };
}

describe("MCP context attachment staging", () => {
  it("expands only marked staged resource snapshots and preserves text, image bytes, metadata, visibility, and group order", async () => {
    const rootPath = await makeTempDir("bb-mcp-context-resource-");
    const resourceSnapshot = JSON.stringify({
      version: 1,
      kind: "resource",
      origin: {
        serverName: "files",
        hostId: "host-7",
        configSnapshotId: "config-2",
      },
      requestedUri: "mcp://files/report",
      result: JSON.parse(
        '{"_meta":{"__proto__":"result-proto"},"contents":[{"uri":"mcp://files/report","mimeType":"text/plain","_meta":{"constructor":"text-meta"},"text":"  preserved\\n"},{"uri":"mcp://files/diagram","mimeType":"image/png","_meta":{"__proto__":"image-meta"},"blob":"AQID"}]}',
      ),
    });
    const lookalike = resourceSnapshot;
    const args = stageArgs({
      content: { "context.json": resourceSnapshot, "lookalike.json": lookalike },
      inputGroups: [
        [{ type: "text", text: "before", mentions: [] }],
        [
          {
            type: "localFile",
            path: "context.json",
            experimental_mcpContext: true,
            visibility: "agent-only",
          },
          { type: "text", text: "after", mentions: [] },
        ],
        [{ type: "localFile", path: "lookalike.json", mimeType: "application/json" }],
      ],
      rootPath,
    });

    const staged = await stagePromptAttachmentGroups(args);

    expect(args.fetchProjectAttachment).toHaveBeenCalledTimes(2);
    expect(staged.inputGroups[0]).toEqual([
      { type: "text", text: "before", mentions: [] },
    ]);
    expect(staged.inputGroups[1]?.map((input) => input.type)).toEqual([
      "text",
      "text",
      "text",
      "text",
      "image",
      "text",
    ]);
    expect(
      staged.inputGroups[1]
        ?.slice(0, 5)
        .every((input) => input.visibility === "agent-only"),
    ).toBe(true);
    expect(staged.inputGroups[1]?.[5]).toEqual({
      type: "text",
      text: "after",
      mentions: [],
    });
    expect(staged.inputGroups[1]?.[0]).toMatchObject({
      text: expect.stringMatching(
        /Configuration snapshot: "config-2"[\s\S]*"__proto__":"result-proto"/u,
      ),
    });
    expect(staged.inputGroups[1]?.[1]).toMatchObject({
      text: expect.stringContaining('"constructor":"text-meta"'),
    });
    expect(staged.inputGroups[1]?.[2]).toEqual({
      type: "text",
      text: "  preserved\n",
      mentions: [],
      visibility: "agent-only",
    });
    expect(staged.inputGroups[1]?.[4]).toEqual({
      type: "image",
      url: "data:image/png;base64,AQID",
      visibility: "agent-only",
    });
    const image = staged.inputGroups[1]?.[4];
    if (image?.type !== "image") throw new Error("Expected staged image input");
    expect(Buffer.from("AQID", "base64")).toEqual(
      Buffer.from(image.url.split(",")[1] ?? "", "base64"),
    );
    expect(staged.inputGroups[2]?.[0]).toMatchObject({ type: "localFile" });
    expect(staged.inputGroups[2]?.[0]).not.toMatchObject({ type: "text" });

    await staged.cleanup();
    await expect(
      fs.stat(path.join(rootPath, "thread-context", "Attachments")),
    ).rejects.toThrow();
  });

  it("keeps ordered user and assistant prompt context, resource links, embedded text, and literal metadata without fetching links", async () => {
    const rootPath = await makeTempDir("bb-mcp-context-prompt-");
    const promptSnapshot = JSON.stringify({
      version: 1,
      kind: "prompt",
      origin: {
        serverName: "prompts",
        hostId: "host-8",
        configSnapshotId: "config-3",
      },
      name: "review",
      arguments: { topic: "MCP" },
      result: JSON.parse(
        '{"_meta":{"__proto__":"prompt-meta"},"messages":[{"role":"user","content":{"type":"text","text":"  user text\\n","annotations":{"priority":0},"_meta":{"constructor":"user-meta"}}},{"role":"assistant","content":{"type":"text","text":"assistant text","_meta":{"__proto__":"assistant-meta"}}},{"role":"user","content":{"type":"resource_link","uri":"mcp://links/one","name":"one","mimeType":"text/plain","_meta":{"constructor":"link-meta"}}},{"role":"assistant","content":{"type":"resource","resource":{"uri":"mcp://embedded/note","mimeType":"text/markdown","text":"embedded text","_meta":{"__proto__":"embedded-meta"}},"_meta":{"constructor":"resource-meta"}}}]}',
      ),
    });
    const args = stageArgs({
      content: { "prompt.json": promptSnapshot },
      inputGroups: [
        [
          {
            type: "localFile",
            path: "prompt.json",
            experimental_mcpContext: true,
          },
        ],
      ],
      rootPath,
    });

    const staged = await stagePromptAttachmentGroups(args);
    const text = staged.inputGroups[0]
      ?.filter((input): input is Extract<PromptInput, { type: "text" }> => input.type === "text")
      .map((input) => input.text) ?? [];

    expect(args.fetchProjectAttachment).toHaveBeenCalledTimes(1);
    expect(text).toEqual(
      expect.arrayContaining([
        expect.stringContaining("MCP prompt user message"),
        "  user text\n",
        expect.stringContaining("MCP prompt assistant message"),
        "assistant text",
        expect.stringContaining('URI: "mcp://links/one"'),
        expect.stringContaining('"constructor":"link-meta"'),
        expect.stringContaining('URI: "mcp://embedded/note"'),
        expect.stringContaining('"__proto__":"prompt-meta"'),
        expect.stringContaining('"__proto__":"embedded-meta"'),
        "embedded text",
      ]),
    );
    expect(text.indexOf("  user text\n")).toBeLessThan(text.indexOf("assistant text"));
    expect(text.indexOf("assistant text")).toBeLessThan(text.indexOf("embedded text"));

    await staged.cleanup();
  });

  it("rejects malformed, audio, and non-image binary snapshots before submission and removes every staged file", async () => {
    const rootPath = await makeTempDir("bb-mcp-context-rejection-");
    const audioSnapshot = JSON.stringify({
      version: 1,
      kind: "prompt",
      origin: {
        serverName: "prompts",
        hostId: "host-9",
        configSnapshotId: "config-4",
      },
      name: "audio",
      arguments: {},
      result: { messages: [{ role: "user", content: { type: "audio", data: "AQID", mimeType: "audio/wav" } }] },
    });
    const binarySnapshot = JSON.stringify({
      version: 1,
      kind: "resource",
      origin: {
        serverName: "files",
        hostId: "host-9",
        configSnapshotId: "config-4",
      },
      requestedUri: "mcp://files/archive",
      result: { contents: [{ uri: "mcp://files/archive", mimeType: "application/octet-stream", blob: "AQID" }] },
    });

    for (const content of ["{not json", audioSnapshot, binarySnapshot]) {
      const args = stageArgs({
        content: { "first.json": JSON.stringify({ version: 1, kind: "resource", origin: { serverName: "files", hostId: "host-9", configSnapshotId: "config-4" }, requestedUri: "mcp://files/first", result: { contents: [] } }), "second.json": content },
        inputGroups: [[
          { type: "localFile", path: "first.json", experimental_mcpContext: true },
          { type: "localFile", path: "second.json", experimental_mcpContext: true },
        ]],
        rootPath,
      });

      await expect(stagePromptAttachmentGroups(args)).rejects.toMatchObject(
        content === "{not json"
          ? {
              code: "mcp_input_invalid_snapshot",
              message: "MCP context snapshot is invalid.",
            }
          : {
              code: "mcp_input_unsupported",
              message:
                "MCP context contains content that this provider cannot accept. Select text or image content.",
            },
      );
      await expect(
        fs.stat(path.join(rootPath, "thread-context", "Attachments")),
      ).rejects.toThrow();
    }
  });

  it("does not expand an unmarked runtime-readable JSON lookalike", async () => {
    const rootPath = await makeTempDir("bb-mcp-context-unmarked-");
    const input: PromptInput = {
      type: "localFile",
      path: "https://example.test/context.json",
      mimeType: "application/json",
    };

    const staged = await stagePromptAttachmentGroups(
      stageArgs({ content: {}, inputGroups: [[input]], rootPath }),
    );

    expect(staged.inputGroups).toEqual([[input]]);
    await staged.cleanup();
  });
});
