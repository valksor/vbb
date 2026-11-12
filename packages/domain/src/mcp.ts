import {
  CallToolResultSchema,
  GetPromptResultSchema,
  ListPromptsResultSchema,
  ListResourceTemplatesResultSchema,
  ListResourcesResultSchema,
  ListToolsResultSchema,
  PromptSchema,
  ReadResourceResultSchema,
  ResourceSchema,
  ResourceTemplateSchema,
  ServerCapabilitiesSchema,
  ToolSchema,
  type CallToolResult,
  type GetPromptResult,
  type ListPromptsResult,
  type ListResourceTemplatesResult,
  type ListResourcesResult,
  type ListToolsResult,
  type Prompt,
  type ReadResourceResult,
  type Resource,
  type ResourceTemplate,
  type ServerCapabilities,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { JsonObject, JsonValue } from "./json-value.js";

function isMcpRecord(value: unknown): value is object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasValidMcpJsonObjectValues(
  value: object,
  ancestors: WeakSet<object>,
): boolean {
  if (ancestors.has(value)) {
    return false;
  }
  ancestors.add(value);
  const valid = Object.values(value).every((entry) =>
    isValidMcpJsonValue(entry, ancestors),
  );
  ancestors.delete(value);
  return valid;
}

function isValidMcpJsonValue(
  value: unknown,
  ancestors: WeakSet<object>,
): value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      return false;
    }
    ancestors.add(value);
    const valid = value.every((entry) => isValidMcpJsonValue(entry, ancestors));
    ancestors.delete(value);
    return valid;
  }
  return isMcpRecord(value) && hasValidMcpJsonObjectValues(value, ancestors);
}

function isMcpJsonObject(value: unknown): value is JsonObject {
  return (
    isMcpRecord(value) && hasValidMcpJsonObjectValues(value, new WeakSet())
  );
}

function isMcpStringRecord(value: unknown): value is Record<string, string> {
  return isMcpRecord(value) && Object.values(value).every(isString);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function losslessSdkSchema<T>(
  schema: z.ZodType<T>,
  preserve: (value: T, parsed: T) => T = (value) => value,
): z.ZodType<T> {
  return z
    .custom<T>((value): value is T => schema.safeParse(value).success)
    .transform((value) => preserve(value, schema.parse(value)));
}

export const mcpJsonObjectSchema: z.ZodType<JsonObject> =
  z.custom<JsonObject>(isMcpJsonObject);
export const mcpStringRecordSchema: z.ZodType<Record<string, string>> =
  z.custom<Record<string, string>>(isMcpStringRecord);

export const mcpToolSchema = losslessSdkSchema(ToolSchema);
export type McpTool = Tool;
export const mcpResourceSchema = losslessSdkSchema(ResourceSchema);
export type McpResource = Resource;
export const mcpResourceTemplateSchema = losslessSdkSchema(
  ResourceTemplateSchema,
);
export type McpResourceTemplate = ResourceTemplate;
export const mcpPromptSchema = losslessSdkSchema(PromptSchema);
export type McpPrompt = Prompt;
export const mcpServerCapabilitiesSchema = losslessSdkSchema(
  ServerCapabilitiesSchema,
);
export type McpServerCapabilities = ServerCapabilities;
export const mcpCallToolResultSchema = losslessSdkSchema(
  CallToolResultSchema,
  (value, parsed) => {
    if (value.content !== undefined) return value;
    return { ...value, content: parsed.content };
  },
);
export type McpCallToolResult = CallToolResult;
export const mcpReadResourceResultSchema = losslessSdkSchema(
  ReadResourceResultSchema,
);
export type McpReadResourceResult = ReadResourceResult;
export const mcpGetPromptResultSchema = losslessSdkSchema(
  GetPromptResultSchema,
);
export type McpGetPromptResult = GetPromptResult;
export const mcpListToolsResultSchema = losslessSdkSchema(
  ListToolsResultSchema,
);
export type McpListToolsResult = ListToolsResult;
export const mcpListResourcesResultSchema = losslessSdkSchema(
  ListResourcesResultSchema,
);
export type McpListResourcesResult = ListResourcesResult;
export const mcpListResourceTemplatesResultSchema = losslessSdkSchema(
  ListResourceTemplatesResultSchema,
);
export type McpListResourceTemplatesResult = ListResourceTemplatesResult;
export const mcpListPromptsResultSchema = losslessSdkSchema(
  ListPromptsResultSchema,
);
export type McpListPromptsResult = ListPromptsResult;

export const mcpSessionBindingSchema = z
  .object({ sessionId: z.string().min(1), snapshotHash: z.string().min(1) })
  .strict();
export type McpSessionBinding = z.infer<typeof mcpSessionBindingSchema>;

export const mcpSessionScopeSchema = z
  .object({
    serverInstanceScope: z.string().min(1),
    hostId: z.string().min(1),
    environmentId: z.string().min(1),
    threadId: z.string().min(1),
    workspacePath: z.string().min(1),
  })
  .strict();
export type McpSessionScope = z.infer<typeof mcpSessionScopeSchema>;

export const mcpServerCatalogSchema = z
  .object({
    serverName: z.string().min(1),
    protocolVersion: z.string().min(1),
    capabilities: mcpServerCapabilitiesSchema,
    tools: z.array(mcpToolSchema),
    resources: z.array(mcpResourceSchema),
    resourceTemplates: z.array(mcpResourceTemplateSchema),
    prompts: z.array(mcpPromptSchema),
  })
  .strict();
export type McpServerCatalog = z.infer<typeof mcpServerCatalogSchema>;

export const mcpPreparedSessionSchema = z
  .object({
    binding: mcpSessionBindingSchema,
    catalogs: z.array(mcpServerCatalogSchema),
  })
  .strict();
export type McpPreparedSession = z.infer<typeof mcpPreparedSessionSchema>;

export const mcpPrepareResultSchema = z.discriminatedUnion("status", [
  z
    .object({ status: z.literal("ready"), session: mcpPreparedSessionSchema })
    .strict(),
  z
    .object({
      status: z.literal("authorization_required"),
      binding: mcpSessionBindingSchema,
      serverName: z.string().min(1),
      challengeId: z.string().min(1),
    })
    .strict(),
]);
export type McpPrepareResult = z.infer<typeof mcpPrepareResultSchema>;

export const mcpContextOriginSchema = z
  .object({
    serverName: z.string().min(1),
    hostId: z.string().min(1),
    configSnapshotId: z.string().min(1),
  })
  .strict();
export type McpContextOrigin = z.infer<typeof mcpContextOriginSchema>;

export type McpContextSnapshot =
  | {
      version: 1;
      kind: "resource";
      origin: McpContextOrigin;
      requestedUri: string;
      result: McpReadResourceResult;
    }
  | {
      version: 1;
      kind: "prompt";
      origin: McpContextOrigin;
      name: string;
      arguments: Record<string, string>;
      result: McpGetPromptResult;
    };

const rawMcpContextSnapshotSchema = z.discriminatedUnion("kind", [
  z
    .object({
      version: z.literal(1),
      kind: z.literal("resource"),
      origin: mcpContextOriginSchema,
      requestedUri: z.string().min(1),
      result: mcpReadResourceResultSchema,
    })
    .strict(),
  z
    .object({
      version: z.literal(1),
      kind: z.literal("prompt"),
      origin: mcpContextOriginSchema,
      name: z.string().min(1),
      arguments: mcpStringRecordSchema,
      result: mcpGetPromptResultSchema,
    })
    .strict(),
]);
export const mcpContextSnapshotSchema: z.ZodType<McpContextSnapshot> =
  z.custom<McpContextSnapshot>(
    (value): value is McpContextSnapshot =>
      rawMcpContextSnapshotSchema.safeParse(value).success,
  );
