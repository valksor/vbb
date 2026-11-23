import {
  mcpContextSnapshotSchema,
  mcpStringRecordSchema,
} from "@bb/domain";
import { z } from "zod";

const httpUrlSchema = z.string().refine(
  (value) => {
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:";
    } catch {
      return false;
    }
  },
  { error: "Expected an HTTP(S) URL" },
);

export const threadMcpResourceChoiceSchema = z
  .object({
    serverName: z.string().min(1),
    uri: z.string().min(1),
    name: z.string().min(1),
    title: z.string().nullable(),
    description: z.string().nullable(),
    mimeType: z.string().nullable(),
  })
  .strict();
export type ThreadMcpResourceChoice = z.infer<
  typeof threadMcpResourceChoiceSchema
>;

export const threadMcpResourceTemplateChoiceSchema = z
  .object({
    serverName: z.string().min(1),
    uriTemplate: z.string().min(1),
    name: z.string().min(1),
    title: z.string().nullable(),
    description: z.string().nullable(),
    mimeType: z.string().nullable(),
    variables: z.array(z.string().min(1)),
  })
  .strict();
export type ThreadMcpResourceTemplateChoice = z.infer<
  typeof threadMcpResourceTemplateChoiceSchema
>;

export const threadMcpPromptArgumentChoiceSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().nullable(),
    required: z.boolean(),
  })
  .strict();
export type ThreadMcpPromptArgumentChoice = z.infer<
  typeof threadMcpPromptArgumentChoiceSchema
>;

export const threadMcpPromptChoiceSchema = z
  .object({
    serverName: z.string().min(1),
    name: z.string().min(1),
    commandName: z.string().min(1),
    title: z.string().nullable(),
    description: z.string().nullable(),
    arguments: z.array(threadMcpPromptArgumentChoiceSchema),
  })
  .strict();
export type ThreadMcpPromptChoice = z.infer<typeof threadMcpPromptChoiceSchema>;

export const threadMcpResourceCatalogSchema = z
  .object({
    sessionId: z.string().min(1),
    resources: z.array(threadMcpResourceChoiceSchema),
    resourceTemplates: z.array(threadMcpResourceTemplateChoiceSchema),
  })
  .strict();
export type ThreadMcpResourceCatalog = z.infer<
  typeof threadMcpResourceCatalogSchema
>;

export const threadMcpPromptCatalogSchema = z
  .object({
    sessionId: z.string().min(1),
    prompts: z.array(threadMcpPromptChoiceSchema),
  })
  .strict();
export type ThreadMcpPromptCatalog = z.infer<typeof threadMcpPromptCatalogSchema>;

export const threadMcpWorkflowErrorSchema = z
  .object({ code: z.string().min(1), message: z.string().min(1) })
  .strict();
export type ThreadMcpWorkflowError = z.infer<typeof threadMcpWorkflowErrorSchema>;

export const threadMcpAuthorizationInteractionSchema = z
  .object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    serverName: z.string().min(1),
    expiresAt: z.number().int().nonnegative(),
    state: z.enum(["required", "pending", "authorized", "cancelled", "expired"]),
  })
  .strict();
export type ThreadMcpAuthorizationInteraction = z.infer<
  typeof threadMcpAuthorizationInteractionSchema
>;

export const threadMcpHeadStateSchema = z
  .object({
    sessionId: z.string().min(1),
    prompts: z.array(threadMcpPromptChoiceSchema),
    authorizations: z.array(threadMcpAuthorizationInteractionSchema),
    error: threadMcpWorkflowErrorSchema.nullable(),
  })
  .strict();
export type ThreadMcpHeadState = z.infer<typeof threadMcpHeadStateSchema>;

export const threadMcpAuthStartRequestSchema = z
  .object({ sessionId: z.string().min(1), serverName: z.string().min(1) })
  .strict();
export type ThreadMcpAuthStartRequest = z.infer<
  typeof threadMcpAuthStartRequestSchema
>;

export const threadMcpAuthStartResponseSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("authorized") }).strict(),
  z
    .object({
      state: z.literal("pending"),
      attemptId: z.string().min(1),
      authorizationUrl: httpUrlSchema,
      expiresAt: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type ThreadMcpAuthStartResponse = z.infer<
  typeof threadMcpAuthStartResponseSchema
>;

export const threadMcpAuthFinishRequestSchema = z.discriminatedUnion("outcome", [
  z
    .object({
      attemptId: z.string().min(1),
      outcome: z.literal("callback"),
      callbackUrl: httpUrlSchema,
    })
    .strict(),
  z
    .object({ attemptId: z.string().min(1), outcome: z.literal("cancelled") })
    .strict(),
]);
export type ThreadMcpAuthFinishRequest = z.infer<
  typeof threadMcpAuthFinishRequestSchema
>;

export const threadMcpAuthFinishResponseSchema = z
  .object({ state: z.enum(["authorized", "cancelled"]) })
  .strict();
export type ThreadMcpAuthFinishResponse = z.infer<
  typeof threadMcpAuthFinishResponseSchema
>;

export const threadMcpAuthDisconnectRequestSchema = z
  .object({ sessionId: z.string().min(1), serverName: z.string().min(1) })
  .strict();
export type ThreadMcpAuthDisconnectRequest = z.infer<
  typeof threadMcpAuthDisconnectRequestSchema
>;

export const threadMcpAuthDisconnectResponseSchema = z
  .object({ state: z.literal("disconnected") })
  .strict();
export type ThreadMcpAuthDisconnectResponse = z.infer<
  typeof threadMcpAuthDisconnectResponseSchema
>;

export const threadMcpResourcesReadRequestSchema = z.union([
  z
    .object({
      sessionId: z.string().min(1),
      serverName: z.string().min(1),
      uri: z.string().min(1),
    })
    .strict(),
  z
    .object({
      sessionId: z.string().min(1),
      serverName: z.string().min(1),
      uriTemplate: z.string().min(1),
      variables: mcpStringRecordSchema,
    })
    .strict(),
]);
export type ThreadMcpResourcesReadRequest = z.infer<
  typeof threadMcpResourcesReadRequestSchema
>;

export const threadMcpResourcesReadResponseSchema = mcpContextSnapshotSchema;
export type ThreadMcpResourcesReadResponse = z.infer<
  typeof threadMcpResourcesReadResponseSchema
>;

export const threadMcpPromptsResolveRequestSchema = z
  .object({
    sessionId: z.string().min(1),
    serverName: z.string().min(1),
    name: z.string().min(1),
    arguments: mcpStringRecordSchema,
  })
  .strict();
export type ThreadMcpPromptsResolveRequest = z.infer<
  typeof threadMcpPromptsResolveRequestSchema
>;

export const threadMcpPromptsResolveResponseSchema = mcpContextSnapshotSchema;
export type ThreadMcpPromptsResolveResponse = z.infer<
  typeof threadMcpPromptsResolveResponseSchema
>;

export const threadMcpAuthorizationRequiredDetailsSchema = z
  .object({
    sessionId: z.string().min(1),
    serverName: z.string().min(1),
    interactionId: z.string().min(1),
  })
  .strict();
export type ThreadMcpAuthorizationRequiredDetails = z.infer<
  typeof threadMcpAuthorizationRequiredDetailsSchema
>;

export const threadMcpAuthCallbackQuerySchema = z.union([
  z
    .object({
      state: z.string().min(1),
      code: z.string().min(1),
      iss: z.string().min(1).optional(),
      error_description: z.string().min(1).optional(),
      error_uri: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      state: z.string().min(1),
      error: z.string().min(1),
      iss: z.string().min(1).optional(),
      error_description: z.string().min(1).optional(),
      error_uri: z.string().min(1).optional(),
    })
    .strict(),
]);
export type ThreadMcpAuthCallbackQuery = z.infer<
  typeof threadMcpAuthCallbackQuerySchema
>;
