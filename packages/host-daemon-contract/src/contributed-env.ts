import { z } from "zod";

export const hostDaemonContributedEnvEntrySchema = z
  .object({
    name: z.string().regex(/^[A-Z_][A-Z0-9_]*$/u),
    value: z.union([
      z.string(),
      z.object({ serverPath: z.string().startsWith("/") }).strict(),
    ]),
    source: z.union([
      z.object({ plugin: z.string().min(1) }).strict(),
      z
        .object({
          core: z.enum([
            "machine-git",
            "machine-environment",
            "project-environment",
          ]),
        })
        .strict(),
    ]),
    reason: z.string(),
  })
  .strict();
export type HostDaemonContributedEnvEntry = z.infer<
  typeof hostDaemonContributedEnvEntrySchema
>;
