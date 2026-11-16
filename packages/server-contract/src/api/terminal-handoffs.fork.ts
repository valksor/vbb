import { z } from "zod";
import { coreHostDaemonCommandRegistry } from "@bb/host-daemon-contract";
import { terminalHandoffResolutionSchema } from "@bb/domain";

export const createTerminalHandoffRequestSchema = coreHostDaemonCommandRegistry[
  "host.terminal_handoff.launch"
].schema
  .pick({ command: true, language: true, cwd: true })
  .extend({
    reason: z
      .string()
      .max(4000)
      .refine((value) => value.trim().length > 0),
  })
  .strict();
export type CreateTerminalHandoffRequest = z.infer<
  typeof createTerminalHandoffRequestSchema
>;

export const launchTerminalHandoffRequestSchema = z
  .object({
    targetId:
      coreHostDaemonCommandRegistry[
        "host.terminal_handoff.launch"
      ].schema.shape.targetId.optional(),
    again: z.boolean().optional(),
  })
  .strict();
export type LaunchTerminalHandoffRequest = z.infer<
  typeof launchTerminalHandoffRequestSchema
>;
export const resolveTerminalHandoffRequestSchema =
  terminalHandoffResolutionSchema;
export type ResolveTerminalHandoffRequest = z.infer<
  typeof resolveTerminalHandoffRequestSchema
>;
export type TerminalHandoffTargets = z.infer<
  (typeof coreHostDaemonCommandRegistry)["host.terminal_handoff.targets"]["resultSchema"]
>;
export type PathTerminalHandoff = { param: { handoffId: string } };
