import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import type { WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import {
  createDesktopThreadPreferenceControl,
  createThreadPreferenceBindings,
  createThreadPreferenceDocuments,
  isThreadPreferenceSender,
  registerThreadPreferenceDocumentEvents,
  reviewThreadPreferenceMenu,
} from "../src/desktop-thread-preference-control.js";

function setup() {
  const child = new EventEmitter() as ChildProcess;
  const send = vi.fn();
  Object.assign(child, { connected: true, send });
  const control = createDesktopThreadPreferenceControl(vi.fn());
  control.attach(child, "generation");
  const message = (payload: object) => child.emit("message", payload);
  const ready = () =>
    message({
      channel: "bb-desktop-preference/ready",
      generation: "generation",
    });
  const requestId = () => send.mock.calls.at(-1)?.[0].requestId as string;
  const result = (id: string, status: string) =>
    message({
      channel: "bb-desktop-preference/result",
      generation: "generation",
      requestId: id,
      status,
    });
  return { child, control, send, message, ready, requestId, result };
}

const input = {
  pluginId: "plugin",
  method: "method",
  input: { threadId: "thread", skipAutoReview: true },
};

describe("desktop preference control", () => {
  it("blocks an outgoing document while another remains eligible and handles renderer loss and re-entry", async () => {
    const { child, control, send, ready, requestId, result } = setup();
    ready();
    const documents = createThreadPreferenceDocuments({
      suspend: async () => {},
      attach: () => true,
    });
    const invalidate = vi.fn();
    const first = new EventEmitter();
    const second = new EventEmitter();
    for (const [id, contents] of [
      [1, first],
      [2, second],
    ] as const) {
      registerThreadPreferenceDocumentEvents({
        contents: contents as WebContents,
        id,
        invalidate,
        documents,
        isVerified: () => true,
      });
      contents.emit("did-navigate");
    }
    const binding = (id: number) => ({
      isCurrent: () => documents.has(id),
      show: async () => false,
    });
    first.emit("did-start-navigation", {}, "http://example/route", true, true);
    first.emit("did-navigate-in-page", {}, "http://example/route", true);
    expect(documents.has(1)).toBe(true);
    first.emit("did-start-navigation", {}, "http://example", false, true);
    expect(documents.has(1)).toBe(false);
    first.emit("did-navigate-in-page", {}, "http://example/route", true);
    expect(documents.has(1)).toBe(false);
    expect(documents.has(2)).toBe(true);
    expect(await control.confirm(input, binding(1))).toBe("unsupported");
    const response = control.confirm(input, binding(2));
    expect(send.mock.calls.at(-1)?.[0].channel).toBe(
      "bb-desktop-preference/prepare",
    );
    result(requestId(), "cancelled");
    expect(await response).toBe("cancelled");
    second.emit("render-process-gone");
    expect(documents.has(2)).toBe(false);
    second.emit("did-navigate-in-page", {}, "http://example/route", true);
    expect(documents.has(2)).toBe(false);
    expect(await control.confirm(input, binding(2))).toBe("unsupported");
    second.emit("did-navigate");
    expect(documents.has(2)).toBe(true);
    expect(invalidate.mock.calls.map((call) => call[0])).toEqual([
      1, 2, 1, 1, 1, 1, 2, 2, 2,
    ]);
    const reentered = control.confirm(input, binding(2));
    result(requestId(), "cancelled");
    expect(await reentered).toBe("cancelled");
    child.emit("disconnect");
  });
  it("chooses a verified menu window or reports it unavailable", async () => {
    const review = vi.fn(async (_window: number) => {});
    const unavailable = vi.fn(async () => {});
    const documents = createThreadPreferenceDocuments({
      suspend: async () => {},
      attach: () => true,
    });
    documents.entered(2);
    await reviewThreadPreferenceMenu({
      focused: 1,
      windows: [1, 2],
      isVerified: (id) => documents.has(id),
      review,
      unavailable,
    });
    expect(review).toHaveBeenCalledWith(2);
    expect(unavailable).not.toHaveBeenCalled();
    documents.left(2);
    await reviewThreadPreferenceMenu({
      focused: 1,
      windows: [1, 2],
      isVerified: (id) => documents.has(id),
      review,
      unavailable,
    });
    expect(unavailable).toHaveBeenCalledOnce();
    expect(review).toHaveBeenCalledOnce();
  });
  it("retains a new document binding after the old request settles", () => {
    const invalidate = vi.fn();
    const bindings = createThreadPreferenceBindings(invalidate);
    const oldBinding = {};
    const newBinding = {};
    const oldSettled = bindings.add(1, oldBinding);
    bindings.invalidate(1);
    bindings.add(1, newBinding);
    oldSettled();
    bindings.invalidate(1);
    expect(invalidate.mock.calls).toEqual([[oldBinding], [newBinding]]);
  });

  it("suspends after the last document closes and waits before reopening", async () => {
    const child = new EventEmitter() as ChildProcess;
    const send = vi.fn();
    Object.assign(child, { connected: true, send });
    const control = createDesktopThreadPreferenceControl(vi.fn());
    let generation = 0;
    const documents = createThreadPreferenceDocuments({
      suspend: () => control.suspend(),
      attach: () => {
        control.attach(child, String(++generation));
        return true;
      },
    });
    documents.entered(1);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    child.emit("message", {
      channel: "bb-desktop-preference/ready",
      generation: "1",
    });
    const response = control.confirm(input, {
      isCurrent: () => true,
      show: async () => true,
    });
    const id = send.mock.calls.at(-1)?.[0].requestId;
    documents.left(1);
    expect(send.mock.calls.slice(-2).map((call) => call[0].channel)).toEqual([
      "bb-desktop-preference/cancel",
      "bb-desktop-preference/suspend",
    ]);
    documents.entered(2);
    await Promise.resolve();
    expect(
      send.mock.calls.filter(
        (call) => call[0].channel === "bb-desktop-preference/hello",
      ),
    ).toHaveLength(1);
    child.emit("message", {
      channel: "bb-desktop-preference/result",
      generation: "1",
      requestId: id,
      status: "cancelled",
    });
    expect(await response).toBe("cancelled");
    await vi.waitFor(() =>
      expect(send.mock.calls.at(-1)?.[0]).toEqual({
        channel: "bb-desktop-preference/hello",
        generation: "2",
      }),
    );
    child.emit("disconnect");
  });

  it("cancels after navigation even when confirmation was sent", async () => {
    const { child, control, send, message, ready, requestId, result } = setup();
    ready();
    const binding = { isCurrent: () => true, show: async () => true };
    const response = control.confirm(input, binding);
    const id = requestId();
    message({
      channel: "bb-desktop-preference/prompt",
      generation: "generation",
      requestId: id,
      title: "t",
      detail: "d",
      threadLabel: "l",
      skipAutoReview: true,
    });
    await vi.waitFor(() =>
      expect(send.mock.calls.at(-1)?.[0].channel).toBe(
        "bb-desktop-preference/confirm",
      ),
    );
    control.invalidate(binding);
    expect(send.mock.calls.at(-1)?.[0].channel).toBe(
      "bb-desktop-preference/cancel",
    );
    result(id, "cancelled");
    expect(await response).toBe("cancelled");
    child.emit("disconnect");
  });

  it("aborts the modal on expiry and cannot confirm after rejection", async () => {
    const { child, control, send, message, ready, requestId, result } = setup();
    ready();
    let signal: AbortSignal | undefined;
    let finish = (_value: boolean) => {};
    const response = control.confirm(input, {
      isCurrent: () => true,
      show: (_prompt, modalSignal) => {
        signal = modalSignal;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    const id = requestId();
    message({
      channel: "bb-desktop-preference/prompt",
      generation: "generation",
      requestId: id,
      title: "t",
      detail: "d",
      threadLabel: "l",
      skipAutoReview: true,
    });
    result(id, "rejected");
    expect(signal?.aborted).toBe(true);
    finish(true);
    expect(await response).toBe("rejected");
    await Promise.resolve();
    expect(
      send.mock.calls.some(
        (call) => call[0].channel === "bb-desktop-preference/confirm",
      ),
    ).toBe(false);
    child.emit("disconnect");
  });
  it("waits for ready before the first probe", async () => {
    const { child, control, send, message, ready, requestId } = setup();
    const probe = control.probe(
      { pluginId: input.pluginId, method: input.method },
      { isCurrent: () => true, show: async () => false },
    );
    expect(send).toHaveBeenCalledTimes(1);
    ready();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    message({
      channel: "bb-desktop-preference/capability",
      generation: "generation",
      requestId: requestId(),
      supported: true,
    });
    expect(await probe).toBe(true);
    child.emit("disconnect");
  });

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])("handles value %s and approval %s", async (skipAutoReview, approved) => {
    const { child, control, send, message, ready, requestId, result } = setup();
    ready();
    const show = vi.fn().mockResolvedValue(approved);
    const response = control.confirm(
      { ...input, input: { ...input.input, skipAutoReview } },
      { isCurrent: () => true, show },
    );
    const id = requestId();
    message({
      channel: "bb-desktop-preference/prompt",
      generation: "generation",
      requestId: id,
      title: "title",
      detail: "detail",
      threadLabel: "thread",
      skipAutoReview,
    });
    await vi.waitFor(() =>
      expect(send.mock.calls.at(-1)?.[0].channel).toBe(
        approved
          ? "bb-desktop-preference/confirm"
          : "bb-desktop-preference/cancel",
      ),
    );
    result(id, approved ? "applied" : "cancelled");
    expect(await response).toBe(approved ? "applied" : "cancelled");
    child.emit("disconnect");
  });

  it("waits for cancellation when switching while a dialog is open", async () => {
    const { child, control, send, message, ready, requestId, result } = setup();
    ready();
    let finishDialog: (value: boolean) => void = () => {};
    const response = control.confirm(input, {
      isCurrent: () => true,
      show: () =>
        new Promise((resolve) => {
          finishDialog = resolve;
        }),
    });
    const id = requestId();
    message({
      channel: "bb-desktop-preference/prompt",
      generation: "generation",
      requestId: id,
      title: "title",
      detail: "detail",
      threadLabel: "thread",
      skipAutoReview: true,
    });
    let switched = false;
    const switching = control.suspend().then(() => {
      switched = true;
    });
    expect(send.mock.calls.slice(-2).map((call) => call[0].channel)).toEqual([
      "bb-desktop-preference/cancel",
      "bb-desktop-preference/suspend",
    ]);
    finishDialog(true);
    await Promise.resolve();
    expect(switched).toBe(false);
    result(id, "cancelled");
    await switching;
    expect(await response).toBe("cancelled");
    expect(
      send.mock.calls.filter(
        (call) => call[0].channel === "bb-desktop-preference/confirm",
      ),
    ).toHaveLength(0);
    child.emit("disconnect");
  });

  it("rejects other windows, frames and targets", () => {
    const args = {
      isAppWindow: true,
      isMainFrame: true,
      documentUrl: "http://localhost:3000/thread/1",
      targetUrl: "http://localhost:3000/",
    };
    expect(isThreadPreferenceSender(args)).toBe(true);
    expect(isThreadPreferenceSender({ ...args, isMainFrame: false })).toBe(
      false,
    );
    expect(isThreadPreferenceSender({ ...args, isAppWindow: false })).toBe(
      false,
    );
    expect(
      isThreadPreferenceSender({
        ...args,
        documentUrl: "http://localhost:3001/",
      }),
    ).toBe(false);
  });

  it("prepares and dismisses only the active, unexpired queued request", async () => {
    const { child, control, send, message, ready, requestId, result } = setup();
    ready();
    message({
      channel: "bb-desktop-preference/queued",
      generation: "other",
      request: {
        id: "q",
        title: "t",
        detail: "d",
        threadLabel: "l",
        skipAutoReview: true,
        expiresAt: Date.now() + 10000,
      },
    });
    expect(control.hasQueue()).toBe(false);
    message({
      channel: "bb-desktop-preference/queued",
      generation: "generation",
      request: {
        id: "q",
        title: "t",
        detail: "d",
        threadLabel: "l",
        skipAutoReview: true,
        expiresAt: Date.now() + 10000,
      },
    });
    expect(control.hasQueue()).toBe(true);
    const response = control.reviewQueued(
      {
        isCurrent: () => true,
        show: async () => false,
      },
      async () => {},
    );
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
      channel: "bb-desktop-preference/prepare-queued",
      queuedRequestId: "q",
    });
    const id = requestId();
    control.dismiss();
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
      channel: "bb-desktop-preference/dismiss",
      queuedRequestId: "q",
    });
    result(id, "cancelled");
    expect(await response).toBe("cancelled");
    message({
      channel: "bb-desktop-preference/queued",
      generation: "generation",
      request: {
        id: "expired",
        title: "t",
        detail: "d",
        threadLabel: "l",
        skipAutoReview: false,
        expiresAt: Date.now() - 1,
      },
    });
    expect(control.hasQueue()).toBe(false);
    child.emit("disconnect");
  });

  it.each(["rejected", "unsupported", "cancelled"] as const)(
    "reports a queued %s result appropriately",
    async (status) => {
      const { child, control, message, ready, requestId, result } = setup();
      ready();
      message({
        channel: "bb-desktop-preference/queued",
        generation: "generation",
        request: {
          id: "q",
          title: "t",
          detail: "d",
          threadLabel: "l",
          skipAutoReview: true,
          expiresAt: Date.now() + 10000,
        },
      });
      const report = vi.fn(async () => {});
      const response = control.reviewQueued(
        { isCurrent: () => true, show: async () => false },
        report,
      );
      result(requestId(), status);
      expect(await response).toBe(status);
      expect(report).toHaveBeenCalledTimes(status === "cancelled" ? 0 : 1);
      child.emit("disconnect");
    },
  );
});
