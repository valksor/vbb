import { z } from "zod";

export const SPACE_ID_PATTERN = /^spc_[23456789abcdefghijkmnpqrstuvwxyz]{10}$/;

export const spaceWorkspaceInputsSchema = z
  .object({
    spaceId: z.string().regex(SPACE_ID_PATTERN),
    directoryRoot: z.string().min(1).nullable().optional(),
  })
  .strict();
