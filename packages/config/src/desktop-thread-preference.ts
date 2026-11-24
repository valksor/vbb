import type { ChildProcess } from "node:child_process";
import { z } from "zod";

const identifier = z.string().min(1).max(256);
const displayText = z.string().max(2048);
const queuedRequest = z.strictObject({
  id: identifier,
  title: displayText,
  detail: displayText,
  threadLabel: displayText,
  skipAutoReview: z.boolean(),
  expiresAt: z.number(),
});

export const desktopThreadPreferenceCommandSchema = z.discriminatedUnion(
  "channel",
  [
    z.strictObject({
      channel: z.literal("bb-desktop-preference/hello"),
      generation: identifier,
    }),
    z.strictObject({
      channel: z.literal("bb-desktop-preference/suspend"),
      generation: identifier,
    }),
    z.strictObject({
      channel: z.literal("bb-desktop-preference/probe"),
      generation: identifier,
      requestId: identifier,
      pluginId: identifier,
      method: identifier,
    }),
    z.strictObject({
      channel: z.literal("bb-desktop-preference/prepare"),
      generation: identifier,
      requestId: identifier,
      pluginId: identifier,
      method: identifier,
      input: z.strictObject({
        threadId: z.string().min(1).max(128),
        skipAutoReview: z.boolean(),
      }),
    }),
    z.strictObject({
      channel: z.literal("bb-desktop-preference/prepare-queued"),
      generation: identifier,
      requestId: identifier,
      queuedRequestId: identifier,
    }),
    z.strictObject({
      channel: z.literal("bb-desktop-preference/confirm"),
      generation: identifier,
      requestId: identifier,
    }),
    z.strictObject({
      channel: z.literal("bb-desktop-preference/cancel"),
      generation: identifier,
      requestId: identifier,
    }),
    z.strictObject({
      channel: z.literal("bb-desktop-preference/dismiss"),
      generation: identifier,
      queuedRequestId: identifier,
    }),
    z.strictObject({
      channel: z.literal("bb-desktop-preference/disconnected"),
    }),
  ],
);
export type DesktopThreadPreferenceCommand = z.infer<
  typeof desktopThreadPreferenceCommandSchema
>;

export const desktopThreadPreferenceMessageSchema = z.discriminatedUnion(
  "channel",
  [
    z.strictObject({
      channel: z.literal("bb-desktop-preference/ready"),
      generation: identifier,
    }),
    z.strictObject({
      channel: z.literal("bb-desktop-preference/capability"),
      generation: identifier,
      requestId: identifier,
      supported: z.boolean(),
    }),
    z.strictObject({
      channel: z.literal("bb-desktop-preference/prompt"),
      generation: identifier,
      requestId: identifier,
      title: displayText,
      detail: displayText,
      threadLabel: displayText,
      skipAutoReview: z.boolean(),
    }),
    z.strictObject({
      channel: z.literal("bb-desktop-preference/result"),
      generation: identifier,
      requestId: identifier,
      status: z.enum(["applied", "cancelled", "rejected", "unsupported"]),
    }),
    z.strictObject({
      channel: z.literal("bb-desktop-preference/queued"),
      generation: identifier,
      request: queuedRequest.nullable(),
    }),
    z.strictObject({
      channel: z.literal("bb-desktop-preference/runtime-disconnected"),
    }),
  ],
);
export type DesktopThreadPreferenceMessage = z.infer<
  typeof desktopThreadPreferenceMessageSchema
>;

export function relayDesktopThreadPreferences(child: ChildProcess): void {
  const forwardCommand = (raw: unknown): void => {
    const parsed = desktopThreadPreferenceCommandSchema.safeParse(raw);
    if (parsed.success && child.connected)
      child.send(parsed.data, () => undefined);
  };
  const forwardMessage = (raw: unknown): void => {
    const parsed = desktopThreadPreferenceMessageSchema.safeParse(raw);
    if (parsed.success && process.connected)
      process.send?.(parsed.data, () => undefined);
  };
  const cleanup = (): void => {
    process.off("message", forwardCommand);
    process.off("disconnect", parentDisconnected);
    child.off("message", forwardMessage);
    child.off("disconnect", childDisconnected);
    child.off("exit", childDisconnected);
  };
  const parentDisconnected = (): void => {
    forwardCommand({ channel: "bb-desktop-preference/disconnected" });
    cleanup();
  };
  const childDisconnected = (): void => {
    forwardMessage({ channel: "bb-desktop-preference/runtime-disconnected" });
    cleanup();
  };
  process.on("message", forwardCommand);
  process.once("disconnect", parentDisconnected);
  child.on("message", forwardMessage);
  child.once("disconnect", childDisconnected);
  child.once("exit", childDisconnected);
}
