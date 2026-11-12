// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useThreadMcpHeadState } from "./thread-mcp-queries";
import { getThreadPendingInteractionInvalidationQueryKeys } from "../cache-owners/cache-invalidation-groups";
import { threadMcpHeadStateQueryKey } from "./query-keys";

const mocks = vi.hoisted(() => ({ headState: vi.fn() }));

vi.mock("@/lib/sdk", () => ({
  sdk: { threads: { experimental_headState: mocks.headState } },
}));

describe("useThreadMcpHeadState", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });
  it("adds the MCP head-state key to interaction invalidation", () => {
    expect(
      getThreadPendingInteractionInvalidationQueryKeys({ threadId: "thread" }),
    ).toContainEqual(threadMcpHeadStateQueryKey("thread"));
  });

  it("starts polling when an authorization begins before the next head-state response", async () => {
    mocks.headState.mockResolvedValue({
      mcp: {
        authorizations: [],
        prompts: [],
        error: null,
        sessionId: "session",
      },
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useThreadMcpHeadState("thread", true), {
      wrapper,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.authorizationPending).toBe(false);
    result.current.setAuthorizationPending(true);
    await waitFor(() => expect(result.current.authorizationPending).toBe(true));
  });

  it("polls only while authorization is pending", async () => {
    vi.useFakeTimers();
    mocks.headState.mockResolvedValue({
      mcp: {
        authorizations: [],
        prompts: [],
        error: null,
        sessionId: "session",
      },
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result, unmount } = renderHook(
      () => useThreadMcpHeadState("thread", true),
      { wrapper },
    );
    await vi.waitFor(() => expect(mocks.headState).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mocks.headState).toHaveBeenCalledTimes(1);
    await act(async () => {
      result.current.setAuthorizationPending(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(mocks.headState).toHaveBeenCalledTimes(2);
    await act(async () => {
      result.current.setAuthorizationPending(false);
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(mocks.headState).toHaveBeenCalledTimes(2);
    unmount();
    client.clear();
  });
});
