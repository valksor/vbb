import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  desktopThreadPreferenceCommandSchema,
  desktopThreadPreferenceMessageSchema,
  relayDesktopThreadPreferences,
} from "../src/desktop-thread-preference.js";

afterEach(() => vi.restoreAllMocks());

describe("desktop thread preference transport", () => {
  it("accepts each protocol variant only in its intended direction", () => {
    const common = { generation: "g", requestId: "r" };
    const commands = [
      { channel: "bb-desktop-preference/hello", generation: "g" },
      { channel: "bb-desktop-preference/suspend", generation: "g" },
      {
        channel: "bb-desktop-preference/probe",
        ...common,
        pluginId: "p",
        method: "m",
      },
      {
        channel: "bb-desktop-preference/prepare",
        ...common,
        pluginId: "p",
        method: "m",
        input: { threadId: "t", skipAutoReview: true },
      },
      {
        channel: "bb-desktop-preference/prepare-queued",
        ...common,
        queuedRequestId: "q",
      },
      { channel: "bb-desktop-preference/confirm", ...common },
      { channel: "bb-desktop-preference/cancel", ...common },
      {
        channel: "bb-desktop-preference/dismiss",
        generation: "g",
        queuedRequestId: "q",
      },
      { channel: "bb-desktop-preference/disconnected" },
    ];
    const messages = [
      { channel: "bb-desktop-preference/ready", generation: "g" },
      {
        channel: "bb-desktop-preference/capability",
        ...common,
        supported: true,
      },
      {
        channel: "bb-desktop-preference/prompt",
        ...common,
        title: "t",
        detail: "d",
        threadLabel: "l",
        skipAutoReview: true,
      },
      ...["applied", "cancelled", "rejected", "unsupported"].map((status) => ({
        channel: "bb-desktop-preference/result",
        ...common,
        status,
      })),
      {
        channel: "bb-desktop-preference/queued",
        generation: "g",
        request: null,
      },
      {
        channel: "bb-desktop-preference/queued",
        generation: "g",
        request: {
          id: "q",
          title: "t",
          detail: "d",
          threadLabel: "l",
          skipAutoReview: false,
          expiresAt: 1,
        },
      },
      { channel: "bb-desktop-preference/runtime-disconnected" },
    ];
    for (const command of commands) {
      expect(
        desktopThreadPreferenceCommandSchema.safeParse(command).success,
      ).toBe(true);
      expect(
        desktopThreadPreferenceMessageSchema.safeParse(command).success,
      ).toBe(false);
    }
    for (const message of messages) {
      expect(
        desktopThreadPreferenceMessageSchema.safeParse(message).success,
      ).toBe(true);
      expect(
        desktopThreadPreferenceCommandSchema.safeParse(message).success,
      ).toBe(false);
    }
  });
  it("validates limits and rejects additional fields", () => {
    const prepare = {
      channel: "bb-desktop-preference/prepare",
      generation: "g",
      requestId: "r",
      pluginId: "p",
      method: "m",
      input: { threadId: "t".repeat(128), skipAutoReview: true },
    };
    expect(
      desktopThreadPreferenceCommandSchema.safeParse(prepare).success,
    ).toBe(true);
    expect(
      desktopThreadPreferenceCommandSchema.safeParse({
        ...prepare,
        input: { ...prepare.input, threadId: "t".repeat(129) },
      }).success,
    ).toBe(false);
    expect(
      desktopThreadPreferenceCommandSchema.safeParse({
        ...prepare,
        generation: "",
      }).success,
    ).toBe(false);
    expect(
      desktopThreadPreferenceCommandSchema.safeParse({
        ...prepare,
        requestId: "r".repeat(257),
      }).success,
    ).toBe(false);
    const prompt = {
      channel: "bb-desktop-preference/prompt",
      generation: "g",
      requestId: "r",
      title: "x".repeat(2048),
      detail: "",
      threadLabel: "",
      skipAutoReview: false,
    };
    expect(desktopThreadPreferenceMessageSchema.safeParse(prompt).success).toBe(
      true,
    );
    expect(
      desktopThreadPreferenceMessageSchema.safeParse({
        ...prompt,
        title: "x".repeat(2049),
      }).success,
    ).toBe(false);
    expect(
      desktopThreadPreferenceMessageSchema.safeParse({
        channel: "bb-desktop-preference/result",
        generation: "g",
        requestId: "r",
        status: "applied",
        extra: true,
      }).success,
    ).toBe(false);
  });

  it.each(["parent", "child"])(
    "relays validated messages in order and handles %s disconnect",
    (end) => {
      const parent = new EventEmitter();
      const child = new EventEmitter() as ChildProcess;
      Object.assign(child, { connected: true, send: vi.fn() });
      const send = vi.fn();
      vi.stubGlobal(
        "process",
        Object.assign(Object.create(process), {
          on: parent.on.bind(parent),
          once: parent.once.bind(parent),
          off: parent.off.bind(parent),
          send,
          connected: true,
        }),
      );
      relayDesktopThreadPreferences(child);
      const hello = { channel: "bb-desktop-preference/hello", generation: "g" };
      const ready = { channel: "bb-desktop-preference/ready", generation: "g" };
      parent.emit("message", hello);
      parent.emit("message", ready);
      parent.emit("message", hello);
      child.emit("message", ready);
      child.emit("message", hello);
      expect(vi.mocked(child.send).mock.calls.map((call) => call[0])).toEqual([
        hello,
        hello,
      ]);
      expect(send.mock.calls.map((call) => call[0])).toEqual([ready]);
      (end === "parent" ? parent : child).emit("disconnect");
      expect(
        end === "parent"
          ? vi.mocked(child.send).mock.calls.at(-1)?.[0]
          : send.mock.calls.at(-1)?.[0],
      ).toEqual({
        channel:
          end === "parent"
            ? "bb-desktop-preference/disconnected"
            : "bb-desktop-preference/runtime-disconnected",
      });
      expect(parent.listenerCount("message")).toBe(0);
      expect(child.listenerCount("message")).toBe(0);
      vi.unstubAllGlobals();
    },
  );
});
