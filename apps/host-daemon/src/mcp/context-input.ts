import {
  mcpContextSnapshotSchema,
  type McpContextSnapshot,
  type PromptInput,
} from "@bb/domain";
import { CommandDispatchError } from "../command-dispatch-support.js";

type PromptInputVisibility = Exclude<PromptInput["visibility"], undefined>;
type McpPromptContent = Extract<
  McpContextSnapshot,
  { kind: "prompt" }
>["result"]["messages"][number]["content"];

const UNSUPPORTED_MCP_INPUT_MESSAGE =
  "MCP context contains content that this provider cannot accept. Select text or image content.";

function invalidSnapshotError(): CommandDispatchError {
  return new CommandDispatchError(
    "mcp_input_invalid_snapshot",
    "MCP context snapshot is invalid.",
  );
}

function unsupportedInputError(): CommandDispatchError {
  return new CommandDispatchError(
    "mcp_input_unsupported",
    UNSUPPORTED_MCP_INPUT_MESSAGE,
  );
}

function json(value: unknown): string {
  return JSON.stringify(value) ?? "null";
}

function visibilityFields(
  visibility: PromptInputVisibility | undefined,
): Pick<PromptInput, "visibility"> {
  return visibility === undefined ? {} : { visibility };
}

function textInput(
  text: string,
  visibility: PromptInputVisibility | undefined,
): PromptInput {
  return { type: "text", text, mentions: [], ...visibilityFields(visibility) };
}

function imageInput(
  data: string,
  mimeType: string,
  visibility: PromptInputVisibility | undefined,
): PromptInput {
  if (!mimeType.toLowerCase().startsWith("image/")) {
    throw unsupportedInputError();
  }
  return {
    type: "image",
    url: `data:${mimeType};base64,${data}`,
    ...visibilityFields(visibility),
  };
}

function originText(snapshot: McpContextSnapshot): string {
  return [
    "MCP context origin",
    `Server name: ${json(snapshot.origin.serverName)}`,
    `Host ID: ${json(snapshot.origin.hostId)}`,
    `Configuration snapshot: ${json(snapshot.origin.configSnapshotId)}`,
  ].join("\n");
}

function blockMetadataText(args: {
  annotations: unknown;
  data?: unknown;
  dataLabel?: string;
  meta: unknown;
  mimeType: string | undefined;
  resourceMeta?: unknown;
  title: string;
  uri?: string;
}): string {
  return [
    args.title,
    ...(args.uri === undefined ? [] : [`URI: ${json(args.uri)}`]),
    ...(args.dataLabel === undefined
      ? []
      : [`${args.dataLabel}: ${json(args.data)}`]),
    `MIME type: ${args.mimeType === undefined ? "(absent)" : json(args.mimeType)}`,
    `Annotations: ${json(args.annotations)}`,
    `_meta: ${json(args.meta)}`,
    ...(args.resourceMeta === undefined
      ? []
      : [`Embedded resource _meta: ${json(args.resourceMeta)}`]),
  ].join("\n");
}

function normalizeResourceContents(
  snapshot: Extract<McpContextSnapshot, { kind: "resource" }>,
  visibility: PromptInputVisibility | undefined,
): PromptInput[] {
  const normalized: PromptInput[] = [
    textInput(
      `${originText(snapshot)}\nRequested URI: ${json(snapshot.requestedUri)}\nResource result _meta: ${json(snapshot.result._meta)}`,
      visibility,
    ),
  ];
  for (const content of snapshot.result.contents) {
    if ("text" in content) {
      normalized.push(
        textInput(
          blockMetadataText({
            annotations: undefined,
            meta: content._meta,
            mimeType: content.mimeType,
            title: "MCP resource text",
            uri: content.uri,
          }),
          visibility,
        ),
        textInput(content.text, visibility),
      );
      continue;
    }
    normalized.push(
      textInput(
        blockMetadataText({
          annotations: undefined,
          meta: content._meta,
          mimeType: content.mimeType,
          title: "MCP resource binary",
          uri: content.uri,
        }),
        visibility,
      ),
      imageInput(content.blob, content.mimeType ?? "", visibility),
    );
  }
  return normalized;
}

function normalizePromptContent(
  content: McpPromptContent,
  visibility: PromptInputVisibility | undefined,
): PromptInput[] {
  if (content.type === "text") {
    return [
      textInput(
        blockMetadataText({
          annotations: content.annotations,
          meta: content._meta,
          mimeType: undefined,
          title: "MCP prompt text",
        }),
        visibility,
      ),
      textInput(content.text, visibility),
    ];
  }
  if (content.type === "image") {
    return [
      textInput(
        blockMetadataText({
          annotations: content.annotations,
          meta: content._meta,
          mimeType: content.mimeType,
          title: "MCP prompt image",
        }),
        visibility,
      ),
      imageInput(content.data, content.mimeType, visibility),
    ];
  }
  if (content.type === "audio") throw unsupportedInputError();
  if (content.type === "resource_link") {
    return [
      textInput(
        blockMetadataText({
          annotations: content.annotations,
          data: {
            description: content.description,
            icons: content.icons,
            name: content.name,
            size: content.size,
            title: content.title,
          },
          dataLabel: "Resource link",
          meta: content._meta,
          mimeType: content.mimeType,
          title: "MCP prompt resource link",
          uri: content.uri,
        }),
        visibility,
      ),
    ];
  }
  if ("text" in content.resource) {
    return [
      textInput(
        blockMetadataText({
          annotations: content.annotations,
          meta: content._meta,
          mimeType: content.resource.mimeType,
          resourceMeta: content.resource._meta,
          title: "MCP prompt embedded text resource",
          uri: content.resource.uri,
        }),
        visibility,
      ),
      textInput(content.resource.text, visibility),
    ];
  }
  return [
    textInput(
      blockMetadataText({
        annotations: content.annotations,
        meta: content._meta,
        mimeType: content.resource.mimeType,
        resourceMeta: content.resource._meta,
        title: "MCP prompt embedded binary resource",
        uri: content.resource.uri,
      }),
      visibility,
    ),
    imageInput(content.resource.blob, content.resource.mimeType ?? "", visibility),
  ];
}

function normalizePrompt(
  snapshot: Extract<McpContextSnapshot, { kind: "prompt" }>,
  visibility: PromptInputVisibility | undefined,
): PromptInput[] {
  const normalized: PromptInput[] = [
    textInput(
      `${originText(snapshot)}\nPrompt name: ${json(snapshot.name)}\nPrompt arguments: ${json(snapshot.arguments)}\nPrompt description: ${json(snapshot.result.description)}\nPrompt result _meta: ${json(snapshot.result._meta)}`,
      visibility,
    ),
  ];
  for (const message of snapshot.result.messages) {
    normalized.push(
      textInput(`MCP prompt ${message.role} message`, visibility),
      ...normalizePromptContent(message.content, visibility),
    );
  }
  return normalized;
}

export function normalizeMcpContextInput(
  bytes: Uint8Array,
  visibility: PromptInputVisibility | undefined,
): PromptInput[] {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw invalidSnapshotError();
  }
  const parsed = mcpContextSnapshotSchema.safeParse(value);
  if (!parsed.success) throw invalidSnapshotError();
  return parsed.data.kind === "resource"
    ? normalizeResourceContents(parsed.data, visibility)
    : normalizePrompt(parsed.data, visibility);
}
