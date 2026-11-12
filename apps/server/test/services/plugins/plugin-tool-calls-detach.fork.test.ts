import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCallResponse } from "@bb/domain";
import { createDeferredPromise } from "@bb/test-helpers";
import {
  PluginToolCallRegistry,
  captureActivePluginToolCall,
  type ActivePluginToolCallHandle,
} from "../../../src/services/plugins/plugin-tool-calls.js";

function textResponse(text: string, success = true): ToolCallResponse {
  return { success, contentItems: [{ type: "inputText", text }] };
}

function createLogger() {
  return {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
}

describe("PluginToolCallRegistry detach on abort", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function start(args: {
    detach: () => boolean;
    roundTrip: AbortController;
    onDetachedResult?: (response: ToolCallResponse) => Promise<void>;
    logger?: ReturnType<typeof createLogger>;
    threadId?: string;
    onHandle?: (handle: ActivePluginToolCallHandle) => void;
  }) {
    const registry = new PluginToolCallRegistry({
      logger: args.logger ?? createLogger(),
    });
    const result = createDeferredPromise<ToolCallResponse>();
    const onDetachedResult = args.onDetachedResult ?? vi.fn(async () => {});
    let toolSignal: AbortSignal | undefined;
    const response = registry.run({
      pluginId: "fixture",
      threadId: args.threadId ?? "thread",
      callId: "call",
      toolName: "held_tool",
      roundTrip: args.roundTrip.signal,
      invoke: async (signal) => {
        toolSignal = signal;
        const handle = captureActivePluginToolCall();
        if (handle === null) throw new Error("no active call");
        handle.armDetachOnAbort(args.detach);
        args.onHandle?.(handle);
        return result.promise;
      },
      onDetachedResult,
    });
    return {
      registry,
      response,
      result,
      onDetachedResult,
      signal: () => toolSignal,
    };
  }

  it("detaches an armed call on a round-trip abort instead of aborting its signal", async () => {
    const roundTrip = new AbortController();
    const detach = vi.fn(() => true);
    const call = start({ detach, roundTrip });
    await vi.advanceTimersByTimeAsync(0);

    roundTrip.abort("request-ended");

    expect(detach).toHaveBeenCalledTimes(1);
    expect(call.signal()?.aborted).toBe(false);
    await expect(call.response).resolves.toMatchObject({ success: false });
    expect(call.registry.size).toBe(1);

    call.result.resolve(textResponse("approved"));
    await vi.advanceTimersByTimeAsync(0);

    expect(call.onDetachedResult).toHaveBeenCalledWith(
      textResponse("approved"),
    );
    expect(call.registry.size).toBe(0);
  });

  it("aborts as before when no armed callback detached a form", async () => {
    const roundTrip = new AbortController();
    const detach = vi.fn(() => false);
    const call = start({ detach, roundTrip });
    await vi.advanceTimersByTimeAsync(0);

    roundTrip.abort("request-ended");

    expect(detach).toHaveBeenCalledTimes(1);
    expect(call.signal()?.aborted).toBe(true);
    expect(call.signal()?.reason).toBe("request-ended");
    call.result.resolve(textResponse("late"));
    await vi.advanceTimersByTimeAsync(0);
    expect(call.onDetachedResult).not.toHaveBeenCalled();
  });

  it("aborts as before when a detach callback throws, and logs it", async () => {
    const logger = createLogger();
    const roundTrip = new AbortController();
    const call = start({
      detach: () => {
        throw new Error("db unavailable");
      },
      logger,
      roundTrip,
    });
    await vi.advanceTimersByTimeAsync(0);

    roundTrip.abort("request-ended");

    expect(call.signal()?.aborted).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("still aborts a detached armed call when its thread is deleted", async () => {
    const roundTrip = new AbortController();
    const call = start({ detach: () => true, roundTrip });
    await vi.advanceTimersByTimeAsync(0);
    roundTrip.abort();

    call.registry.abortForThreads(["thread"], "thread-deleted");

    expect(call.signal()?.aborted).toBe(true);
    call.result.resolve(textResponse("dismissed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(call.onDetachedResult).not.toHaveBeenCalled();
  });

  it("spares a call detached by an abort from a user stop only when asked to", async () => {
    const roundTrip = new AbortController();
    const call = start({ detach: () => true, roundTrip });
    await vi.advanceTimersByTimeAsync(0);
    roundTrip.abort();

    call.registry.abortForThreads(["thread"], "thread-stopped", {
      sparingDetachedForms: true,
    });
    expect(call.signal()?.aborted).toBe(false);

    call.registry.abortForThreads(["thread"], "thread-stopped");
    expect(call.signal()?.aborted).toBe(true);
  });

  it("does not spare an ordinary call that was never detached by an abort", async () => {
    const call = start({
      detach: () => true,
      roundTrip: new AbortController(),
    });
    await vi.advanceTimersByTimeAsync(0);

    call.registry.abortForThreads(["thread"], "thread-stopped", {
      sparingDetachedForms: true,
    });

    expect(call.signal()?.aborted).toBe(true);
  });

  it("delivers the result of a detached call whose form was not cancelled", async () => {
    const roundTrip = new AbortController();
    const call = start({ detach: () => true, roundTrip });
    await vi.advanceTimersByTimeAsync(0);
    roundTrip.abort();

    call.result.resolve(textResponse("changes requested"));
    await vi.advanceTimersByTimeAsync(0);

    expect(call.onDetachedResult).toHaveBeenCalledTimes(1);
  });

  it("drops the result of a detached call marked for suppression and logs who and why", async () => {
    const logger = createLogger();
    const roundTrip = new AbortController();
    let handle: ActivePluginToolCallHandle | undefined;
    const call = start({
      detach: () => true,
      logger,
      onHandle: (captured) => {
        handle = captured;
      },
      roundTrip,
    });
    await vi.advanceTimersByTimeAsync(0);
    roundTrip.abort();

    handle?.suppressDetachedDelivery({
      interactionId: "pint_1",
      reason: "user",
    });
    call.result.resolve(textResponse("closed (cancelled)"));
    await vi.advanceTimersByTimeAsync(0);

    expect(call.onDetachedResult).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread",
        interactionId: "pint_1",
        reason: "user",
      }),
      expect.stringContaining("Dropped a detached plugin tool result"),
    );
    expect(call.registry.size).toBe(0);
  });

  it("ignores the suppression mark while the call is still on its round trip", async () => {
    let handle: ActivePluginToolCallHandle | undefined;
    const call = start({
      detach: () => true,
      onHandle: (captured) => {
        handle = captured;
      },
      roundTrip: new AbortController(),
    });
    await vi.advanceTimersByTimeAsync(0);

    handle?.suppressDetachedDelivery({
      interactionId: "pint_1",
      reason: "user",
    });
    call.result.resolve(textResponse("closed (cancelled)"));

    await expect(call.response).resolves.toEqual(
      textResponse("closed (cancelled)"),
    );
    expect(call.onDetachedResult).not.toHaveBeenCalled();
  });

  it("detaches the call on demand, so a later round-trip abort and a sparing stop leave its signal alone", async () => {
    const roundTrip = new AbortController();
    let handle: ActivePluginToolCallHandle | undefined;
    const call = start({
      detach: () => true,
      onHandle: (captured) => {
        handle = captured;
      },
      roundTrip,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(handle?.isFormDetached()).toBe(false);

    expect(handle?.detachFormCall()).toBe(true);
    expect(handle?.detachFormCall()).toBe(true);
    expect(handle?.isFormDetached()).toBe(true);
    await expect(call.response).resolves.toMatchObject({ success: false });

    roundTrip.abort("request-ended");
    call.registry.abortForThreads(["thread"], "thread-stopped", {
      sparingDetachedForms: true,
    });
    expect(call.signal()?.aborted).toBe(false);

    call.result.resolve(textResponse("approved"));
    await vi.advanceTimersByTimeAsync(0);
    expect(call.onDetachedResult).toHaveBeenCalledWith(
      textResponse("approved"),
    );
  });

  it("refuses an on-demand detach once the call settled or was aborted", async () => {
    const settled = start({
      detach: () => true,
      roundTrip: new AbortController(),
    });
    await vi.advanceTimersByTimeAsync(0);
    settled.result.resolve(textResponse("done"));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled.registry.size).toBe(0);

    let handle: ActivePluginToolCallHandle | undefined;
    const aborted = start({
      detach: () => false,
      onHandle: (captured) => {
        handle = captured;
      },
      roundTrip: new AbortController(),
    });
    await vi.advanceTimersByTimeAsync(0);
    aborted.registry.abortForThreads(["thread"], "thread-deleted");
    expect(handle?.detachFormCall()).toBe(false);
  });

  it("aborts only the detached form calls of the given threads on request", async () => {
    const roundTrip = new AbortController();
    const detached = start({ detach: () => true, roundTrip });
    const ordinary = start({
      detach: () => false,
      roundTrip: new AbortController(),
    });
    await vi.advanceTimersByTimeAsync(0);
    roundTrip.abort();

    detached.registry.abortDetachedFormsForThreads(
      ["thread"],
      "thread-archived",
    );
    ordinary.registry.abortDetachedFormsForThreads(
      ["thread"],
      "thread-archived",
    );

    expect(detached.signal()?.aborted).toBe(true);
    expect(detached.signal()?.reason).toBe("thread-archived");
    expect(ordinary.signal()?.aborted).toBe(false);
  });

  it("captures no handle outside a tool call", () => {
    expect(captureActivePluginToolCall()).toBeNull();
  });
});
