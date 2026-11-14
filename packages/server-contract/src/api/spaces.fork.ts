import { threadStatusSchema } from "@bb/domain";
import { z } from "zod";

export const SPACE_BRIEF_MAX_LENGTH = 20000;
export const SPACE_NAME_MAX_LENGTH = 120;

const spaceNameSchema = z.string().trim().min(1).max(SPACE_NAME_MAX_LENGTH);
const spaceBriefSchema = z.string().max(SPACE_BRIEF_MAX_LENGTH);

export const spaceSchema = z
  .object({
    id: z.string(),
    name: z.string().min(1),
    brief: z.string(),
    briefUpdatedBy: z.string().nullable(),
    directory: z.string(),
    directoryRoot: z.string().nullable(),
    directoryLocked: z.boolean(),
    projectIds: z.array(z.string()),
    archivedAt: z.number().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();
export type Space = z.infer<typeof spaceSchema>;

export const createSpaceRequestSchema = z
  .object({
    name: spaceNameSchema,
    brief: spaceBriefSchema.optional(),
    directoryRoot: z.string().min(1).optional(),
    projectIds: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type CreateSpaceRequest = z.infer<typeof createSpaceRequestSchema>;

export const updateSpaceRequestSchema = z
  .object({
    id: z.string().min(1),
    name: spaceNameSchema.optional(),
    brief: spaceBriefSchema.optional(),
    directoryRoot: z.string().min(1).nullable().optional(),
    projectIds: z.array(z.string().min(1)).optional(),
    archived: z.boolean().optional(),
  })
  .strict();
export type UpdateSpaceRequest = z.infer<typeof updateSpaceRequestSchema>;

export const deleteSpaceRequestSchema = z
  .object({
    id: z.string().min(1),
  })
  .strict();
export type DeleteSpaceRequest = z.infer<typeof deleteSpaceRequestSchema>;

export const spaceThreadSchema = z
  .object({
    id: z.string(),
    title: z.string().nullable(),
    projectId: z.string(),
    projectName: z.string(),
    status: threadStatusSchema,
    archivedAt: z.number().nullable(),
  })
  .strict();
export type SpaceThread = z.infer<typeof spaceThreadSchema>;

export const spaceSummarySchema = z
  .object({
    threadId: z.string(),
    summary: z.string(),
    updatedAt: z.number(),
    kind: z.literal("model-generated"),
  })
  .strict();
export type SpaceSummary = z.infer<typeof spaceSummarySchema>;

export const spaceDetailResponseSchema = spaceSchema.extend({
  threads: z.array(spaceThreadSchema),
  summaries: z.array(spaceSummarySchema),
});
export type SpaceDetailResponse = z.infer<typeof spaceDetailResponseSchema>;

export const deleteSpaceResponseSchema = z
  .object({
    id: z.string(),
    directory: z.string(),
    updatedThreadCount: z.number().int().nonnegative(),
  })
  .strict();
export type DeleteSpaceResponse = z.infer<typeof deleteSpaceResponseSchema>;
