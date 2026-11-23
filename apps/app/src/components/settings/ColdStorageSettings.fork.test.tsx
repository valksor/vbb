// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeThread } from "@bb/test-helpers/domain-fixtures";
import { CompactViewportOverrideProvider } from "@bb/shared-ui/hooks/use-compact-viewport";
import type { ColdStorageStatusResponse } from "@bb/server-contract";
import { threadQueryKey } from "@/hooks/queries/query-keys";
import { getThreadLocationPath } from "@/lib/route-paths";
import { LocationProbe } from "@/test/location-probe";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { ColdStorageSettings } from "./ColdStorageSettings.fork";

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("@/components/ui/app-toast", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/components/ui/app-toast")>();
  return {
    ...original,
    appToast: { ...original.appToast, error: toast.error },
  };
});

const SWITCH_LABEL = "Move archived history to cold storage";
const RETENTION_LABEL = "Move archived history after";

const STATUS: ColdStorageStatusResponse = {
  autoVacuumMode: "none",
  coldThreadCount: 2,
  eligibleCount: 5,
  enabled: false,
  lastFailure: null,
  moveAfterDays: 7,
  movedBytes: 2048,
  nextRetryAt: null,
  obsoleteFailure: null,
  pendingMoveCount: 1,
  restoredBytes: 100,
  returnedBytes: 0,
  storage: {
    databaseBytes: 5 * 1024 * 1024,
    databaseFreelistBytes: 1024,
    databaseWalBytes: 0,
    liveColdArchiveBytes: 4096,
    liveColdArchiveFiles: 2,
    obsoleteColdArchiveBytes: 0,
    obsoleteColdArchiveFiles: 0,
  },
};

interface Deferred {
  promise: Promise<Response>;
  resolve: (response: Response) => void;
}

function deferred(): Deferred {
  let resolve: (response: Response) => void = () => undefined;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface Server {
  patches: unknown[];
  statusCalls: () => number;
  status: ColdStorageStatusResponse;
  statusFailure: string | null;
  statusGate: Promise<Response> | null;
  patchResponse: () => Promise<Response>;
  threadResponse: () => Response;
}

function startServer(): Server {
  const server: Server = {
    patches: [],
    statusCalls: () => statusCalls,
    status: STATUS,
    statusFailure: null,
    statusGate: null,
    patchResponse: async () =>
      Response.json({
        enabled: server.status.enabled,
        moveAfterDays: server.status.moveAfterDays,
      }),
    threadResponse: () =>
      Response.json(
        { code: "not_found", message: "no thread" },
        { status: 404 },
      ),
  };
  let statusCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request
          ? input
          : new Request(new URL(String(input), "http://bb.test"), init);
      const { pathname } = new URL(request.url);
      if (pathname === "/api/v1/cold-storage/status") {
        statusCalls += 1;
        if (server.statusGate !== null) return server.statusGate;
        if (server.statusFailure !== null) {
          return Response.json(
            { code: "internal_error", message: server.statusFailure },
            { status: 500 },
          );
        }
        return Response.json(server.status);
      }
      if (pathname === "/api/v1/cold-storage/settings") {
        const body = JSON.parse(await request.text());
        server.patches.push(body);
        const response = await server.patchResponse();
        if (response.ok) server.status = { ...server.status, ...body };
        return response;
      }
      if (pathname.startsWith("/api/v1/threads/"))
        return server.threadResponse();
      return Response.json({}, { status: 404 });
    }),
  );
  return server;
}

const pendingFrames = new Map<number, FrameRequestCallback>();
let nextFrameId = 0;

function runFrames() {
  for (let i = 0; i < 4; i += 1) {
    act(() => {
      const queued = Array.from(pendingFrames.values());
      pendingFrames.clear();
      for (const callback of queued) callback(performance.now());
    });
  }
}

function renderSettings() {
  const harness = createQueryClientTestHarness();
  render(
    <MemoryRouter initialEntries={["/settings/archived"]}>
      <CompactViewportOverrideProvider isCompactViewport>
        <ColdStorageSettings />
        <LocationProbe />
      </CompactViewportOverrideProvider>
    </MemoryRouter>,
    { wrapper: harness.wrapper },
  );
  return harness;
}

function switchControl(): HTMLElement {
  return screen.getByRole("switch", { name: SWITCH_LABEL });
}

function retentionControl(): HTMLElement {
  return screen.getByRole("combobox", { name: RETENTION_LABEL });
}

async function loaded() {
  await screen.findByText("Due now (excluding retries waiting)");
}

async function choose(optionName: string) {
  fireEvent.click(retentionControl());
  runFrames();
  fireEvent.click(
    within(screen.getByRole("listbox")).getByRole("option", {
      name: optionName,
    }),
  );
  runFrames();
}

function anchors(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-settings-anchor]")]
    .map((element) => element.dataset.settingsAnchor ?? "")
    .sort();
}

beforeEach(() => {
  pendingFrames.clear();
  toast.error.mockReset();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    nextFrameId += 1;
    pendingFrames.set(nextFrameId, callback);
    return nextFrameId;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    pendingFrames.delete(id);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ColdStorageSettings", () => {
  it("renders both anchored controls disabled while the status loads", async () => {
    const server = startServer();
    const statusGate = deferred();
    server.statusGate = statusGate.promise;
    renderSettings();

    expect(anchors()).toEqual([RETENTION_LABEL, SWITCH_LABEL]);
    expect(screen.getByText("Loading cold storage status…")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(retentionControl().hasAttribute("disabled")).toBe(true);
    expect(retentionControl().textContent).toBe("Loading…");

    statusGate.resolve(Response.json(STATUS));
    await loaded();
    expect(switchControl().hasAttribute("disabled")).toBe(false);
    expect(retentionControl().textContent).toBe("After 1 week");
  });

  it("keeps both anchored controls, disabled, and shows the error when the first load fails", async () => {
    const server = startServer();
    server.statusFailure = "Database busy";
    renderSettings();

    expect(
      await screen.findByText(
        /Couldn’t load cold storage status · .*Database busy/u,
      ),
    ).toBeTruthy();
    expect(anchors()).toEqual([RETENTION_LABEL, SWITCH_LABEL]);
    expect(screen.queryByRole("switch")).toBeNull();
    expect(retentionControl().hasAttribute("disabled")).toBe(true);
    expect(retentionControl().textContent).toBe("Unavailable");
  });

  it("shows the status rows, the eligible-count sentence and the auto vacuum note", async () => {
    startServer();
    renderSettings();
    await loaded();

    expect(
      screen.getByText("5 archived threads are ready to move once this is on."),
    ).toBeTruthy();
    for (const label of [
      "Due now (excluding retries waiting)",
      "In cold storage",
      "Last failure",
      "History moved",
      "History restored",
      "Returned to disk",
      "Database file",
      "Database write-ahead log",
      "Reusable database pages",
      "Cold archive files",
      "Obsolete files awaiting deletion",
      "Database auto vacuum",
    ]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.getByText("5.0 MB")).toBeTruthy();
    expect(screen.getByText("2 files · 4.0 KB")).toBeTruthy();
    expect(screen.getByRole("note").textContent).toContain(
      "does not shrink the database file",
    );
  });

  it.each([
    {
      eligibleCount: 0,
      enabled: true,
      text: "No archived threads are ready to move.",
    },
    {
      eligibleCount: 1,
      enabled: true,
      text: "1 archived thread is ready to move.",
    },
    {
      eligibleCount: 3,
      enabled: true,
      text: "3 archived threads are ready to move.",
    },
    {
      eligibleCount: 1,
      enabled: false,
      text: "1 archived thread is ready to move once this is on.",
    },
  ])(
    "words the eligible count $eligibleCount (enabled: $enabled)",
    async (row) => {
      const server = startServer();
      server.status = {
        ...STATUS,
        eligibleCount: row.eligibleCount,
        enabled: row.enabled,
      };
      renderSettings();
      await loaded();
      expect(screen.getByText(row.text)).toBeTruthy();
    },
  );

  it("labels the due-now count apart from the ready-to-move count", async () => {
    const server = startServer();
    server.status = { ...STATUS, eligibleCount: 5, pendingMoveCount: 2 };
    renderSettings();
    await loaded();

    expect(
      screen.getByText("5 archived threads are ready to move once this is on."),
    ).toBeTruthy();
    expect(
      screen.getByText("Due now (excluding retries waiting)").nextElementSibling
        ?.textContent,
    ).toBe("2 threads");
  });

  it("saves the switch and shows the new state", async () => {
    const server = startServer();
    renderSettings();
    await loaded();
    expect(screen.getAllByText("Off")).toHaveLength(2);

    fireEvent.click(switchControl());

    await waitFor(() => expect(server.patches).toEqual([{ enabled: true }]));
    await waitFor(() =>
      expect(switchControl().getAttribute("aria-checked")).toBe("true"),
    );
    expect(screen.getByText("On")).toBeTruthy();
    expect(screen.getAllByText("Off")).toHaveLength(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("lists an out-of-preset value as its own option and saves a preset over it", async () => {
    const server = startServer();
    server.status = { ...STATUS, moveAfterDays: 10 };
    renderSettings();
    await loaded();
    expect(retentionControl().textContent).toBe("After 10 days");

    fireEvent.click(retentionControl());
    runFrames();
    const options = within(screen.getByRole("listbox"))
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(options).toEqual([
      "Never",
      "After 1 day",
      "After 3 days",
      "After 1 week",
      "After 10 days",
      "After 2 weeks",
      "After 30 days",
      "After 60 days",
      "After 90 days",
      "After 180 days",
      "After 1 year",
    ]);
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    runFrames();

    await choose("After 1 week");
    await waitFor(() => expect(server.patches).toEqual([{ moveAfterDays: 7 }]));
  });

  it("saves null for Never", async () => {
    const server = startServer();
    renderSettings();
    await loaded();

    await choose("Never");

    await waitFor(() =>
      expect(server.patches).toEqual([{ moveAfterDays: null }]),
    );
    await waitFor(() => expect(retentionControl().textContent).toBe("Never"));
  });

  it("rolls a failed save back and shows exactly one toast", async () => {
    const server = startServer();
    server.patchResponse = async () =>
      Response.json(
        { code: "internal_error", message: "Disk full" },
        { status: 500 },
      );
    renderSettings();
    await loaded();

    fireEvent.click(switchControl());

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith("Couldn’t save setting", {
      description: `${SWITCH_LABEL} · HTTP 500: Disk full`,
    });
    await waitFor(() =>
      expect(switchControl().getAttribute("aria-checked")).toBe("false"),
    );
    expect(screen.getAllByText("Off")).toHaveLength(2);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("shows the failure toast once even when the section unmounts before the save fails", async () => {
    const server = startServer();
    const gate = deferred();
    server.patchResponse = () => gate.promise;
    renderSettings();
    await loaded();

    fireEvent.click(switchControl());
    await waitFor(() => expect(server.patches).toEqual([{ enabled: true }]));
    cleanup();
    expect(toast.error).not.toHaveBeenCalled();

    gate.resolve(
      Response.json(
        { code: "internal_error", message: "Disk full" },
        { status: 500 },
      ),
    );

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith("Couldn’t save setting", {
      description: `${SWITCH_LABEL} · HTTP 500: Disk full`,
    });
  });

  it("disables both controls while a save is pending and shows the optimistic value", async () => {
    const server = startServer();
    const gate = deferred();
    server.patchResponse = () => gate.promise;
    renderSettings();
    await loaded();

    fireEvent.click(switchControl());

    await waitFor(() =>
      expect(switchControl().getAttribute("aria-checked")).toBe("true"),
    );
    expect(switchControl().hasAttribute("disabled")).toBe(true);
    expect(retentionControl().hasAttribute("disabled")).toBe(true);

    gate.resolve(Response.json({ enabled: true, moveAfterDays: 7 }));
    await waitFor(() =>
      expect(switchControl().hasAttribute("disabled")).toBe(false),
    );
    expect(retentionControl().hasAttribute("disabled")).toBe(false);
  });

  it("does not revert the optimistic value when a poll lands during a slow save", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = startServer();
    const gate = deferred();
    server.patchResponse = () => gate.promise;
    renderSettings();
    await loaded();
    const callsBeforeSave = server.statusCalls();

    fireEvent.click(switchControl());
    await waitFor(() =>
      expect(switchControl().getAttribute("aria-checked")).toBe("true"),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });

    expect(server.statusCalls()).toBe(callsBeforeSave);
    expect(switchControl().getAttribute("aria-checked")).toBe("true");

    gate.resolve(Response.json({ enabled: true, moveAfterDays: 7 }));
    await waitFor(() =>
      expect(switchControl().hasAttribute("disabled")).toBe(false),
    );
    expect(switchControl().getAttribute("aria-checked")).toBe("true");
  });

  it("discards a poll that was already in flight when the save started", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = startServer();
    const patchGate = deferred();
    server.patchResponse = () => patchGate.promise;
    renderSettings();
    await loaded();

    const heldPoll = deferred();
    server.statusGate = heldPoll.promise;
    const callsBeforePoll = server.statusCalls();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(server.statusCalls()).toBe(callsBeforePoll + 1);

    fireEvent.click(switchControl());
    await waitFor(() =>
      expect(switchControl().getAttribute("aria-checked")).toBe("true"),
    );
    heldPoll.resolve(Response.json({ ...STATUS, enabled: false }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(switchControl().getAttribute("aria-checked")).toBe("true");

    server.statusGate = null;
    patchGate.resolve(Response.json({ enabled: true, moveAfterDays: 7 }));
    await waitFor(() =>
      expect(switchControl().hasAttribute("disabled")).toBe(false),
    );
    expect(switchControl().getAttribute("aria-checked")).toBe("true");
  });

  it("keeps the status rows when a background poll fails after data loaded", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = startServer();
    renderSettings();
    await loaded();

    server.statusFailure = "Database busy";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });

    expect(server.statusCalls()).toBeGreaterThan(1);
    expect(
      screen.getByText("Due now (excluding retries waiting)"),
    ).toBeTruthy();
    expect(screen.queryByText(/Couldn’t load cold storage status/u)).toBeNull();
    expect(switchControl().hasAttribute("disabled")).toBe(false);
  });

  describe("failure link", () => {
    const FAILED = {
      ...STATUS,
      lastFailure: {
        attempts: 3,
        category: "insufficient_space",
        threadId: "thr_failed",
      },
      nextRetryAt: null,
    } as const satisfies ColdStorageStatusResponse;

    it("shows the failure and opens the thread in its project", async () => {
      const server = startServer();
      server.status = FAILED;
      const { queryClient } = renderSettings();
      queryClient.setQueryData(
        threadQueryKey("thr_failed"),
        makeThread({ id: "thr_failed", projectId: "prj_owner" }),
      );
      await loaded();
      expect(
        screen.getByText(/Not enough disk space · thread/u).textContent,
      ).toContain("attempt 3");

      fireEvent.click(screen.getByRole("button", { name: "thr_failed" }));

      await waitFor(() =>
        expect(screen.getByTestId("location").textContent).toBe(
          getThreadLocationPath({
            projectId: "prj_owner",
            threadId: "thr_failed",
          }),
        ),
      );
    });

    it("shows the retry time while it is ahead and retry pending once it passed", async () => {
      const server = startServer();
      server.status = { ...FAILED, nextRetryAt: Date.now() + 10 * 60_000 };
      renderSettings();
      await loaded();
      expect(screen.getByText(/attempt 3/u).textContent).toMatch(
        /retry in (9|10)m/u,
      );
      cleanup();

      server.status = { ...FAILED, nextRetryAt: Date.now() - 5 * 60_000 };
      renderSettings();
      await loaded();
      const failure = screen.getByText(/attempt 3/u).textContent;
      expect(failure).toContain("retry pending");
      expect(failure).not.toMatch(/retry in/u);
    });

    it("falls back to the bare thread route when the lookup fails", async () => {
      const server = startServer();
      server.status = FAILED;
      renderSettings();
      await loaded();

      fireEvent.click(screen.getByRole("button", { name: "thr_failed" }));

      await waitFor(() =>
        expect(screen.getByTestId("location").textContent).toBe(
          "/threads/thr_failed",
        ),
      );
    });
  });
});
