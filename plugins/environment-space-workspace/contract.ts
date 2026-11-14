import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const spaceWorkspaceHostContract = defineRpcContract({
  ensureSpaceDirectory: {
    input: z
      .object({
        spaceId: z.string().min(1),
        directoryRoot: z.string().min(1).nullable().optional(),
      })
      .strict(),
    output: z.object({ path: z.string().min(1) }).strict(),
  },
});
