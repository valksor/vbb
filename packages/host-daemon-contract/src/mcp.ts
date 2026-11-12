import { normalizedMcpConfigSchema } from "@bb/config/mcp";
import {
  mcpCallToolResultSchema,
  mcpGetPromptResultSchema,
  mcpPreparedSessionSchema,
  mcpPrepareResultSchema,
  mcpPromptSchema,
  mcpReadResourceResultSchema,
  mcpResourceSchema,
  mcpResourceTemplateSchema,
  mcpSessionBindingSchema,
  mcpSessionScopeSchema,
  mcpJsonObjectSchema,
  mcpStringRecordSchema,
} from "@bb/domain";
import { z } from "zod";
import { hostDaemonContributedEnvEntrySchema } from "./contributed-env.js";

const scopeBindingSchema = z
  .object({ scope: mcpSessionScopeSchema, binding: mcpSessionBindingSchema })
  .strict();
const disposedSchema = z.object({ disposed: z.literal(true) }).strict();
const authorizedSchema = z.object({ authorized: z.literal(true) }).strict();
const cancelledSchema = z.object({ cancelled: z.literal(true) }).strict();
const disconnectedSchema = z.object({ disconnected: z.literal(true) }).strict();

export const mcpPrepareRequestSchema = z
  .object({
    scope: mcpSessionScopeSchema,
    preparationId: z.string().min(1),
    snapshotHash: z.string().min(1),
    config: normalizedMcpConfigSchema,
    contributedEnv: z.array(hostDaemonContributedEnvEntrySchema),
  })
  .strict();
export type McpPrepareRequest = z.infer<typeof mcpPrepareRequestSchema>;
export { mcpPrepareResultSchema };
export type { McpPrepareResult } from "@bb/domain";
export const mcpDisposeRequestSchema = scopeBindingSchema;
export const mcpRecoverRequestSchema = scopeBindingSchema;
export const mcpRecoverResultSchema = z
  .object({ session: mcpPreparedSessionSchema.nullable() })
  .strict();
export const mcpToolCallRequestSchema = scopeBindingSchema
  .extend({
    callId: z.string().min(1),
    serverName: z.string().min(1),
    toolName: z.string().min(1),
    arguments: mcpJsonObjectSchema,
  })
  .strict();
export const mcpResourcesListRequestSchema = scopeBindingSchema
  .extend({ serverName: z.string().min(1) })
  .strict();
export const mcpResourcesListResultSchema = z
  .object({
    resources: z.array(mcpResourceSchema),
    resourceTemplates: z.array(mcpResourceTemplateSchema),
  })
  .strict();
export const mcpResourceReadRequestSchema = scopeBindingSchema
  .extend({ serverName: z.string().min(1), uri: z.string().min(1) })
  .strict();
export const mcpPromptsListRequestSchema = scopeBindingSchema
  .extend({ serverName: z.string().min(1) })
  .strict();
export const mcpPromptsListResultSchema = z
  .object({ prompts: z.array(mcpPromptSchema) })
  .strict();
export const mcpPromptGetRequestSchema = scopeBindingSchema
  .extend({
    serverName: z.string().min(1),
    name: z.string().min(1),
    arguments: mcpStringRecordSchema,
  })
  .strict();
export const mcpAuthorizationStartRequestSchema = scopeBindingSchema
  .extend({
    serverName: z.string().min(1),
    challengeId: z.string().min(1),
    attemptId: z.string().min(1),
    state: z.string().min(1),
    redirectUri: z.string().url(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export const mcpAuthorizationStartResultSchema = z
  .object({ authorizationUrl: z.string().url() })
  .strict();
export const mcpAuthorizationFinishRequestSchema = scopeBindingSchema
  .extend({
    attemptId: z.string().min(1),
    code: z.string().min(1),
    issuer: z.string().nullable(),
  })
  .strict();
export const mcpAuthorizationCancelRequestSchema = scopeBindingSchema
  .extend({ attemptId: z.string().min(1) })
  .strict();
export const mcpAuthorizationDisconnectRequestSchema = scopeBindingSchema
  .extend({ serverName: z.string().min(1) })
  .strict();

export const mcpRpcSchemas = {
  "mcp.session.prepare": [
    mcpPrepareRequestSchema.extend({ type: z.literal("mcp.session.prepare") }),
    mcpPrepareResultSchema,
  ],
  "mcp.session.dispose": [
    mcpDisposeRequestSchema.extend({ type: z.literal("mcp.session.dispose") }),
    disposedSchema,
  ],
  "mcp.session.recover": [
    mcpRecoverRequestSchema.extend({ type: z.literal("mcp.session.recover") }),
    mcpRecoverResultSchema,
  ],
  "mcp.tools.call": [
    mcpToolCallRequestSchema.extend({ type: z.literal("mcp.tools.call") }),
    mcpCallToolResultSchema,
  ],
  "mcp.resources.list": [
    mcpResourcesListRequestSchema.extend({
      type: z.literal("mcp.resources.list"),
    }),
    mcpResourcesListResultSchema,
  ],
  "mcp.resources.read": [
    mcpResourceReadRequestSchema.extend({
      type: z.literal("mcp.resources.read"),
    }),
    mcpReadResourceResultSchema,
  ],
  "mcp.prompts.list": [
    mcpPromptsListRequestSchema.extend({ type: z.literal("mcp.prompts.list") }),
    mcpPromptsListResultSchema,
  ],
  "mcp.prompts.get": [
    mcpPromptGetRequestSchema.extend({ type: z.literal("mcp.prompts.get") }),
    mcpGetPromptResultSchema,
  ],
  "mcp.authorization.start": [
    mcpAuthorizationStartRequestSchema.extend({
      type: z.literal("mcp.authorization.start"),
    }),
    mcpAuthorizationStartResultSchema,
  ],
  "mcp.authorization.finish": [
    mcpAuthorizationFinishRequestSchema.extend({
      type: z.literal("mcp.authorization.finish"),
    }),
    authorizedSchema,
  ],
  "mcp.authorization.cancel": [
    mcpAuthorizationCancelRequestSchema.extend({
      type: z.literal("mcp.authorization.cancel"),
    }),
    cancelledSchema,
  ],
  "mcp.authorization.disconnect": [
    mcpAuthorizationDisconnectRequestSchema.extend({
      type: z.literal("mcp.authorization.disconnect"),
    }),
    disconnectedSchema,
  ],
} as const;
