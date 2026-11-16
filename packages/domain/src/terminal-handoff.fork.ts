import { z } from "zod";

const launchAttempt = {
  attemptId: z.string().min(1),
  targetId: z.string().min(1),
  targetLabel: z.string().min(1),
};

export const terminalHandoffLaunchSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unattempted") }).strict(),
  z.object({ state: z.literal("launching"), ...launchAttempt }).strict(),
  z.object({ state: z.literal("acknowledged"), ...launchAttempt }).strict(),
  z
    .object({
      state: z.literal("failed"),
      ...launchAttempt,
      errorCode: z.string(),
      errorMessage: z.string(),
    })
    .strict(),
  z.object({ state: z.literal("uncertain"), ...launchAttempt }).strict(),
]);
export type TerminalHandoffLaunch = z.infer<typeof terminalHandoffLaunchSchema>;

export const terminalHandoffPayloadSchema = z.object({
  kind: z.literal("terminal_command"),
  command: z.string(),
  language: z.enum(["sh", "bash", "zsh", "shell"]),
  cwd: z.string(),
  reason: z.string(),
  environmentId: z.string().min(1),
  hostId: z.string().min(1),
  source: z
    .object({ callId: z.string().min(1), turnId: z.string().min(1) })
    .nullable(),
  launch: terminalHandoffLaunchSchema,
});
export type TerminalHandoffPayload = z.infer<
  typeof terminalHandoffPayloadSchema
>;

export const terminalHandoffResolutionSchema = z.discriminatedUnion("outcome", [
  z
    .object({
      kind: z.literal("terminal_command_outcome"),
      outcome: z.literal("completed"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("terminal_command_outcome"),
      outcome: z.literal("failed"),
      details: z.string().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("terminal_command_outcome"),
      outcome: z.literal("cancelled"),
    })
    .strict(),
]);
export type TerminalHandoffResolution = z.infer<
  typeof terminalHandoffResolutionSchema
>;
