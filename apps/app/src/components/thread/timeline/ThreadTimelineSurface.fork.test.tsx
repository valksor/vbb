// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActiveThinking } from "@bb/domain";
import { commandRow } from "@/test/fixtures/thread-timeline-rows";
import { ThreadTimelineSurface } from "./ThreadTimelineSurface";

vi.mock("@/hooks/queries/system-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/queries/system-queries")>()),
  useSystemConfig: () => ({ data: undefined }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ThreadTimelineSurface ongoing indicator time", () => {
  const commandStartedAt = new Date(2026, 9, 1, 9, 5, 0).getTime();
  const commandCompletedAt = new Date(2026, 9, 1, 9, 17, 0).getTime();
  const thinkingStartedAt = new Date(2026, 9, 1, 9, 21, 0).getTime();

  function renderSurface(activeThinking: ActiveThinking | null) {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ThreadTimelineSurface
            activeThinking={activeThinking}
            contextBoundarySeq={null}
            isThreadTimelinePending={false}
            showOngoingIndicator
            threadId="thread-1"
            threadRuntimeDisplayStatus="active"
            timelineError={false}
            timelineRows={[
              commandRow({
                command: "pnpm test",
                startedAt: commandStartedAt,
                durationMs: commandCompletedAt - commandStartedAt,
              }),
            ]}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it("dates Working... from when the last row finished", () => {
    renderSurface(null);

    expect(screen.getByText("09:17").tagName).toBe("TIME");
  });

  it("dates Thinking... from when the reasoning started", () => {
    renderSurface({
      id: "reasoning-1",
      text: "",
      startedAt: thinkingStartedAt,
      updatedAt: thinkingStartedAt + 60_000,
    });

    expect(screen.getByText("09:21").tagName).toBe("TIME");
    expect(screen.queryByText("09:17")).toBeNull();
  });
});

describe("ThreadTimelineSurface history restore", () => {
  function renderRestore(
    props: Partial<Parameters<typeof ThreadTimelineSurface>[0]>,
  ) {
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ThreadTimelineSurface
            activeThinking={null}
            contextBoundarySeq={null}
            isThreadTimelinePending={false}
            showOngoingIndicator={false}
            threadId="thread-1"
            threadRuntimeDisplayStatus="idle"
            timelineError={false}
            timelineRows={[]}
            {...props}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it("shows the restoring state instead of the loading skeleton while the history loads", () => {
    renderRestore({
      historyRestore: {
        kind: "pending",
        processedRows: 3,
        stage: "restoring",
        totalRows: 10,
      },
      isThreadTimelinePending: true,
    });
    expect(screen.getByRole("status", { name: "Restoring history" })).toBeTruthy();
    expect(screen.getByText("3 of 10 rows")).toBeTruthy();
  });

  it("shows the fixed failure message and Retry instead of Failed to load timeline", () => {
    const onRetryHistoryRestore = vi.fn();
    renderRestore({
      historyRestore: {
        kind: "failed",
        message: "History restoration failed because the disk is full.",
        permanent: false,
      },
      onRetryHistoryRestore,
      timelineError: true,
    });
    expect(screen.queryByText("Failed to load timeline")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain(
      "History restoration failed because the disk is full.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetryHistoryRestore).toHaveBeenCalledTimes(1);
  });

  it("explains a permanent failure without offering Retry", () => {
    renderRestore({
      historyRestore: {
        kind: "failed",
        message: "The stored history file is missing and the history cannot be restored.",
        permanent: true,
      },
      onRetryHistoryRestore: vi.fn(),
      timelineError: true,
    });
    expect(screen.getByRole("alert").textContent).toContain(
      "The archived history is kept, but it cannot be restored.",
    );
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("keeps Failed to load timeline for errors that are not restore states", () => {
    renderRestore({ historyRestore: null, timelineError: true });
    expect(screen.getByText("Failed to load timeline")).toBeTruthy();
  });
});
