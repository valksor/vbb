// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { Provider, createStore } from "jotai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComposerQuickReply } from "@bb/domain";
import { createDeferredPromise } from "@bb/test-helpers";
import { quickRepliesAtom } from "@/components/promptbox/banner/quick-replies-preference";
import { useQuickRepliesCard } from "./ThreadDetailPromptArea.quick-replies.fork";

const mocks = vi.hoisted(() => ({ showMutationErrorToast: vi.fn() }));

vi.mock("@/lib/mutation-errors", () => ({
  showMutationErrorToast: mocks.showMutationErrorToast,
}));

type HookArgs = Parameters<typeof useQuickRepliesCard>[0];

function Harness({ args }: { args: HookArgs }) {
  return useQuickRepliesCard(args);
}

function createArgs(overrides: Partial<HookArgs> = {}): HookArgs {
  return {
    compactFirst: false,
    environmentId: "env_1",
    focusBottomPluginComposer: vi.fn(),
    followUpExecutionSelection: null,
    isDefaultExecutionOptionsLoading: false,
    isFollowUpSubmitting: false,
    isHandoffSelection: false,
    isQueueMutationPending: false,
    runtimeDisplayStatus: "idle",
    sendMessage: {
      isPending: false,
      mutateAsync: vi.fn().mockResolvedValue({}),
    },
    sentMessageEditIsUndefined: true,
    setFullHistoryThreadId: vi.fn(),
    shouldHideComposer: false,
    submitMode: { kind: "ready" },
    threadId: "thr_1",
    ...overrides,
  };
}

function renderHarness(
  args: HookArgs,
  replies: readonly ComposerQuickReply[] = [{ text: "continue" }],
) {
  const store = createStore();
  store.set(quickRepliesAtom, [...replies]);
  return {
    store,
    ...render(
      <Provider store={store}>
        <Harness args={args} />
      </Provider>,
    ),
  };
}

afterEach(() => {
  cleanup();
  mocks.showMutationErrorToast.mockReset();
});

describe("useQuickRepliesCard", () => {
  it("returns the same node across renders while its inputs are unchanged", () => {
    const args = createArgs();
    const store = createStore();
    store.set(quickRepliesAtom, [{ text: "Continue" }]);
    const { result, rerender } = renderHook(() => useQuickRepliesCard(args), {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });

    const first = result.current;
    rerender();

    expect(first).not.toBeNull();
    expect(result.current).toBe(first);
  });

  it("returns a new node when the card visibility changes", () => {
    let args = createArgs();
    const store = createStore();
    store.set(quickRepliesAtom, [{ text: "Continue" }]);
    const { result, rerender } = renderHook(() => useQuickRepliesCard(args), {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });
    const first = result.current;

    args = createArgs({ shouldHideComposer: true });
    rerender();

    expect(first).not.toBeNull();
    expect(result.current).toBeNull();
  });

  it.each([
    ["handoff", { isHandoffSelection: true }],
    ["sent edit", { sentMessageEditIsUndefined: false }],
    ["no environment", { environmentId: null }],
    ["hidden composer", { shouldHideComposer: true }],
    [
      "blocked submit mode",
      { submitMode: { kind: "blocked", reason: "unavailable" } },
    ],
  ] satisfies readonly [string, Partial<HookArgs>][])(
    "hides for %s and returns when eligible",
    (_name, blocked) => {
      const { rerender, store } = renderHarness(createArgs(blocked));
      expect(
        screen.queryByRole("button", { name: "Send “continue”" }),
      ).toBeNull();
      rerender(
        <Provider store={store}>
          <Harness args={createArgs()} />
        </Provider>,
      );
      expect(
        screen.getByRole("button", { name: "Send “continue”" }),
      ).toBeTruthy();
    },
  );

  it.each([
    ["ready", "idle", { kind: "ready" }],
    ["ready", "error", { kind: "ready" }],
    ["queue", "active", { kind: "queue", onStop: () => {} }],
    ["queue-while-stopping", "stopping", { kind: "queue-while-stopping" }],
  ] satisfies readonly [
    string,
    HookArgs["runtimeDisplayStatus"],
    HookArgs["submitMode"],
  ][])(
    "shows for submit mode %s while the thread is %s",
    (_name, runtimeDisplayStatus, submitMode) => {
      renderHarness(createArgs({ runtimeDisplayStatus, submitMode }));
      expect(
        screen.getByRole("button", { name: "Send “continue”" }),
      ).toBeTruthy();
    },
  );

  it("queues without clearing full history while the thread runs", async () => {
    const mutateAsync = vi.fn().mockResolvedValue({});
    const setFullHistoryThreadId = vi.fn();
    renderHarness(
      createArgs({
        runtimeDisplayStatus: "active",
        submitMode: { kind: "queue", onStop: () => {} },
        sendMessage: { isPending: false, mutateAsync },
        setFullHistoryThreadId,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Send “continue”" }));
    await act(async () => {});

    expect(mutateAsync).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: "thr_1",
        input: [{ type: "text", text: "continue", mentions: [] }],
        mode: "queue-if-active",
      }),
    );
    expect(setFullHistoryThreadId).not.toHaveBeenCalled();
    expect(mocks.showMutationErrorToast).not.toHaveBeenCalled();
  });

  it("queues while the thread is stopping", async () => {
    const mutateAsync = vi.fn().mockResolvedValue({});
    renderHarness(
      createArgs({
        runtimeDisplayStatus: "stopping",
        submitMode: { kind: "queue-while-stopping" },
        sendMessage: { isPending: false, mutateAsync },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Send “continue”" }));
    await act(async () => {});

    expect(mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "queue-if-active" }),
    );
  });

  it("reports a failed queue as a queue failure", async () => {
    const error = new Error("no");
    renderHarness(
      createArgs({
        runtimeDisplayStatus: "active",
        submitMode: { kind: "queue", onStop: () => {} },
        sendMessage: {
          isPending: false,
          mutateAsync: vi.fn().mockRejectedValue(error),
        },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Send “continue”" }));
    await act(async () => {});

    expect(mocks.showMutationErrorToast).toHaveBeenCalledExactlyOnceWith({
      error,
      fallbackMessage: "Failed to queue message",
      lifecycleOperation: "queue_message",
    });
  });

  it("reports a failed send as a send failure", async () => {
    const error = new Error("no");
    renderHarness(
      createArgs({
        sendMessage: {
          isPending: false,
          mutateAsync: vi.fn().mockRejectedValue(error),
        },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Send “continue”" }));
    await act(async () => {});

    expect(mocks.showMutationErrorToast).toHaveBeenCalledExactlyOnceWith({
      error,
      fallbackMessage: "Failed to send message",
      lifecycleOperation: "send_message",
    });
  });

  it.each([
    ["only a send is in flight", { isFollowUpSubmitting: true }],
    ["only a queue mutation is pending", { isQueueMutationPending: true }],
  ] satisfies readonly [string, Partial<HookArgs>][])(
    "disables the button when %s and enables it once both clear",
    (_name, pending) => {
      const { rerender, store } = renderHarness(createArgs(pending));
      const button = () =>
        screen.getByRole("button", {
          name: "Send “continue”",
        }) as HTMLButtonElement;
      expect(button().getAttribute("aria-disabled")).toBe("true");

      rerender(
        <Provider store={store}>
          <Harness args={createArgs()} />
        </Provider>,
      );

      expect(button().hasAttribute("aria-disabled")).toBe(false);
    },
  );

  it("does not send while default execution options load and the thread is idle", () => {
    const mutateAsync = vi.fn().mockResolvedValue({});
    renderHarness(
      createArgs({
        isDefaultExecutionOptionsLoading: true,
        sendMessage: { isPending: false, mutateAsync },
      }),
    );

    const button = screen.getByRole("button", {
      name: "Send “continue”",
    }) as HTMLButtonElement;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button);

    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it("still queues while default execution options load and the thread runs", async () => {
    const mutateAsync = vi.fn().mockResolvedValue({});
    renderHarness(
      createArgs({
        isDefaultExecutionOptionsLoading: true,
        runtimeDisplayStatus: "active",
        submitMode: { kind: "queue", onStop: () => {} },
        sendMessage: { isPending: false, mutateAsync },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Send “continue”" }));
    await act(async () => {});

    expect(mutateAsync).toHaveBeenCalledOnce();
  });

  it("sends once for two synchronous presses before the mutation resolves", async () => {
    const pending = createDeferredPromise<{}>();
    const mutateAsync = vi.fn().mockReturnValue(pending.promise);
    renderHarness(
      createArgs({ sendMessage: { isPending: false, mutateAsync } }),
    );
    const button = screen.getByRole("button", { name: "Send “continue”" });

    fireEvent.click(button);
    fireEvent.click(button);

    expect(mutateAsync).toHaveBeenCalledTimes(1);
    await act(async () => {
      pending.resolve({});
    });
  });

  it("hides for empty preferences and shows a configured list", () => {
    renderHarness(createArgs(), []);
    expect(
      screen.queryByRole("button", { name: "Send “continue”" }),
    ).toBeNull();
    cleanup();
    renderHarness(createArgs(), [{ text: "continue" }]);
    expect(
      screen.getByRole("button", { name: "Send “continue”" }),
    ).toBeTruthy();
  });

  it("clears full history only after success and retries after rejection", async () => {
    const first = createDeferredPromise<{}>();
    const mutateAsync = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue({});
    const setFullHistoryThreadId = vi.fn();
    renderHarness(
      createArgs({
        sendMessage: { isPending: false, mutateAsync },
        setFullHistoryThreadId,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Send “continue”" }));
    expect(setFullHistoryThreadId).not.toHaveBeenCalled();
    await act(async () => {
      first.resolve({});
    });
    expect(setFullHistoryThreadId).toHaveBeenCalledExactlyOnceWith(null);
    const rejected = createDeferredPromise<{}>();
    mutateAsync.mockReturnValueOnce(rejected.promise);
    fireEvent.click(screen.getByRole("button", { name: "Send “continue”" }));
    await act(async () => {
      rejected.reject(new Error("no"));
    });
    expect(setFullHistoryThreadId).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Send “continue”" }));
    expect(mutateAsync).toHaveBeenCalledTimes(3);
  });

  it.each([[false], [true]] as const)(
    "uses compactFirst %s in the built request",
    (compactFirst) => {
      const mutateAsync = vi.fn().mockResolvedValue({});
      renderHarness(
        createArgs({
          compactFirst,
          sendMessage: { isPending: false, mutateAsync },
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Send “continue”" }));
      expect(mutateAsync).toHaveBeenCalledWith(
        expect.objectContaining(
          compactFirst ? { compactFirst: true } : { mode: "queue-if-active" },
        ),
      );
    },
  );
});
