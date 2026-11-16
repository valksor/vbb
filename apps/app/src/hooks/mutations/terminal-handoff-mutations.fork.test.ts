// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import {
  threadPendingInteractionsQueryKey,
  threadTimelineQueryKeyPrefix,
} from "@/hooks/queries/query-keys";
import { appToast } from "@/components/ui/app-toast";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { BbHttpError } from "@bb/sdk/browser";
import { useTerminalHandoffMutations } from "./terminal-handoff-mutations.fork";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  launch: vi.fn(),
  resolve: vi.fn(),
}));
vi.mock("@/lib/sdk", () => ({
  sdk: {
    terminalHandoffs: {
      create: mocks.create,
      launch: mocks.launch,
      resolve: mocks.resolve,
    },
  },
}));
describe("terminal handoff mutations", () => {
  it("invalidates interaction and timeline queries after an ambiguous launch failure", async () => {
    mocks.launch.mockRejectedValue(new Error("uncertain"));
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const hook = renderHook(() => useTerminalHandoffMutations("thr_test"), {
      wrapper,
    });
    await act(async () => {
      await hook.result.current.launch
        .mutateAsync({ handoffId: "pint_test" })
        .catch(() => {});
    });
    await waitFor(() => expect(invalidate).toHaveBeenCalled());
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: threadPendingInteractionsQueryKey("thr_test"),
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: threadTimelineQueryKeyPrefix("thr_test"),
    });
    queryClient.clear();
  });
  it("does not raise a global toast for inline create, launch, or outcome failures", async () => {
    const error = new BbHttpError({
      status: 409,
      code: "run_command_disabled",
      message:
        "Command launching is disabled on the execution machine. Enable it before running this command.",
      body: null,
    });
    mocks.create.mockRejectedValue(error);
    mocks.launch.mockRejectedValue(error);
    mocks.resolve.mockRejectedValue(error);
    const { wrapper, queryClient } = createQueryClientTestHarness();
    const toast = vi.spyOn(appToast, "error");
    const hook = renderHook(() => useTerminalHandoffMutations("thr_test"), {
      wrapper,
    });
    await act(async () => {
      await hook.result.current.create
        .mutateAsync({
          threadId: "thr_test",
          command: "echo ok",
          language: "sh",
          cwd: "/tmp",
          reason: "input",
        })
        .catch(() => {});
      await hook.result.current.launch
        .mutateAsync({ handoffId: "pint_test" })
        .catch(() => {});
      await hook.result.current.resolve
        .mutateAsync({
          handoffId: "pint_test",
          kind: "terminal_command_outcome",
          outcome: "cancelled",
        })
        .catch(() => {});
    });
    expect(toast).not.toHaveBeenCalled();
    toast.mockRestore();
    queryClient.clear();
  });
});
