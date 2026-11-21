// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PluginBrowserBbSdk,
  PluginThreadAction,
  PluginThreadActionTarget,
} from "@get-bb/plugin-sdk";
import { PERSONAL_PROJECT_ID } from "@bb/domain";
import type { Space } from "@bb/server-contract";
import { makeThreadListEntry } from "@bb/test-helpers/domain-fixtures";
import { sidebarNavigationQueryKey } from "@/hooks/queries/query-keys";
import {
  makeProjectWithThreadsResponse,
  makeSidebarBootstrapResponse,
} from "@/test/fixtures/projects";
import { CORE_THREAD_ACTIONS } from "./core-thread-actions";
import {
  spaceThreadAction,
  useSpaceActionData,
  type SpaceActionData,
} from "./space-thread-action.fork";

const toast = vi.hoisted(() => ({ showMutationErrorToast: vi.fn() }));
vi.mock("@/lib/mutation-errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mutation-errors")>()),
  showMutationErrorToast: toast.showMutationErrorToast,
}));

const WORK_DIRECTORY = "/work/.bb/spaces/spc_work";

function makeSpace(overrides: Partial<Space> & Pick<Space, "id" | "name">): Space {
  return {
    brief: "",
    briefUpdatedBy: null,
    directory: `/data/spaces/${overrides.id}`,
    directoryRoot: null,
    directoryLocked: false,
    projectIds: [],
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeTarget(
  overrides: Partial<PluginThreadActionTarget> = {},
): PluginThreadActionTarget {
  return {
    id: "thr_1",
    projectId: "proj_a",
    parentThreadId: null,
    parentNotifications: "auto",
    archivedAt: null,
    pinnedAt: null,
    sectionId: null,
    isUnread: false,
    isHidden: false,
    status: "idle",
    environment: null,
    ...overrides,
  };
}

const WORK = makeSpace({ id: "spc_work", name: "Work", directory: WORK_DIRECTORY });
const HOME = makeSpace({ id: "spc_home", name: "Home" });
const OLD = makeSpace({ id: "spc_old", name: "Old", archivedAt: 9 });

function makeData(overrides: Partial<SpaceActionData> = {}): SpaceActionData {
  return {
    spaces: [HOME, OLD, WORK],
    threadSpaceIds: { thr_1: null },
    projectNames: { proj_a: "Alpha", proj_b: "Beta" },
    ...overrides,
  };
}

const update = vi.fn();
const sdk = { threads: { update } } as unknown as PluginBrowserBbSdk;

function evaluate(
  data: SpaceActionData,
  thread: PluginThreadActionTarget = makeTarget(),
): PluginThreadAction | null {
  return spaceThreadAction({
    thread,
    data,
    sdk,
  } as Parameters<typeof spaceThreadAction>[0]);
}

function choiceById(action: PluginThreadAction | null, id: string) {
  return action?.choices?.items.find((item) => item.id === id);
}

beforeEach(() => {
  update.mockReset();
  update.mockResolvedValue({});
  toast.showMutationErrorToast.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Move to Space registration", () => {
  it("is registered once in the organize group after Rename", () => {
    const ids = CORE_THREAD_ACTIONS.filter((entry) => entry.id === "space");
    expect(ids).toHaveLength(1);
    const rename = CORE_THREAD_ACTIONS.find((entry) => entry.id === "rename");
    expect(ids[0]?.group).toBe(rename?.group);
    expect(ids[0]?.order).toBeGreaterThan(rename?.order ?? 0);
  });
});

describe("Move to Space choices", () => {
  it("lists No Space and the non-archived Spaces by name", () => {
    const action = evaluate(makeData());
    expect(action?.choices?.items.map((item) => item.label)).toEqual([
      "No Space",
      "Home",
      "Work",
    ]);
    expect(choiceById(action, "spc_old")).toBeUndefined();
  });

  it("selects the current Space and names it in the detail", () => {
    const action = evaluate(makeData({ threadSpaceIds: { thr_1: "spc_work" } }));
    expect(action?.detail).toBe("Work");
    expect(choiceById(action, "spc_work")?.selected).toBe(true);
    expect(choiceById(action, "spc_home")?.selected).toBe(false);
    expect(choiceById(action, "")?.selected).toBe(false);
  });

  it("selects No Space for a thread without a Space", () => {
    const action = evaluate(makeData());
    expect(action?.detail).toBe("No Space");
    expect(choiceById(action, "")?.selected).toBe(true);
  });

  it("marks no choice selected and keeps the action enabled for an unknown thread", () => {
    const action = evaluate(makeData({ threadSpaceIds: {} }));
    expect(action?.disabled).toBeUndefined();
    expect(action?.detail).toBeUndefined();
    expect(action?.choices?.items.some((item) => item.selected)).toBe(false);
  });

  it("is hidden without non-archived Spaces when the thread has no Space", () => {
    expect(evaluate(makeData({ spaces: [OLD] }))).toBeNull();
    expect(evaluate(makeData({ spaces: [] }))).toBeNull();
  });

  it("stays available for a thread in an archived Space", () => {
    const action = evaluate(
      makeData({ spaces: [OLD], threadSpaceIds: { thr_1: "spc_old" } }),
    );
    expect(action?.detail).toBe("Old");
    expect(action?.choices?.items.map((item) => item.id)).toEqual([""]);
  });
});

describe("Move to Space allowed projects", () => {
  const restricted = makeSpace({
    id: "spc_work",
    name: "Work",
    projectIds: ["proj_b"],
  });

  it("disables a Space that does not allow the thread's project and says why", () => {
    const action = evaluate(makeData({ spaces: [HOME, restricted] }));
    expect(choiceById(action, "spc_work")?.disabled).toBe(true);
    expect(choiceById(action, "spc_home")?.disabled).toBe(false);
    expect(action?.choices?.hint).toBe(
      "Project Alpha is not allowed in Work.",
    );
  });

  it("enables a Space that allows the thread's project", () => {
    const action = evaluate(
      makeData({ spaces: [HOME, restricted] }),
      makeTarget({ projectId: "proj_b" }),
    );
    expect(choiceById(action, "spc_work")?.disabled).toBe(false);
    expect(action?.choices?.hint).toBeUndefined();
  });

  it("enables a restricted Space for a thread without a project", () => {
    const action = evaluate(
      makeData({ spaces: [restricted] }),
      makeTarget({ projectId: PERSONAL_PROJECT_ID }),
    );
    expect(choiceById(action, "spc_work")?.disabled).toBe(false);
  });
});

describe("Move to Space for a project-less thread in its Space directory", () => {
  const data = makeData({ threadSpaceIds: { thr_1: "spc_work" } });

  it("disables the whole action with the reason", () => {
    const action = evaluate(
      data,
      makeTarget({
        projectId: PERSONAL_PROJECT_ID,
        environment: { id: "env_1", path: WORK_DIRECTORY },
      }),
    );
    expect(action?.disabled).toBe(true);
    expect(action?.choices).toBeUndefined();
    expect(action?.detail).toBe(
      "A thread without a project works in its Space directory and cannot leave its Space",
    );
  });

  it("keeps the action enabled when the thread runs outside the Space directory", () => {
    const action = evaluate(
      data,
      makeTarget({
        projectId: PERSONAL_PROJECT_ID,
        environment: { id: "env_1", path: "/home/me/personal" },
      }),
    );
    expect(action?.disabled).toBeUndefined();
    expect(action?.choices).toBeDefined();
  });

  it("keeps the action enabled for a project thread in the Space directory", () => {
    const action = evaluate(
      data,
      makeTarget({ environment: { id: "env_1", path: WORK_DIRECTORY } }),
    );
    expect(action?.disabled).toBeUndefined();
  });

  it("keeps the action enabled for a project-less thread without a Space", () => {
    const action = evaluate(
      makeData(),
      makeTarget({
        projectId: PERSONAL_PROJECT_ID,
        environment: { id: "env_1", path: WORK_DIRECTORY },
      }),
    );
    expect(action?.disabled).toBeUndefined();
  });
});

describe("Move to Space run", () => {
  it("sends the picked Space id", async () => {
    await evaluate(makeData())?.run({ value: "spc_home", requestRename: vi.fn() });
    expect(update).toHaveBeenCalledWith({
      threadId: "thr_1",
      spaceId: "spc_home",
    });
  });

  it("sends null for No Space", async () => {
    await evaluate(makeData({ threadSpaceIds: { thr_1: "spc_work" } }))?.run({
      value: "",
      requestRename: vi.fn(),
    });
    expect(update).toHaveBeenCalledWith({ threadId: "thr_1", spaceId: null });
  });

  it("sends nothing without a picked value", async () => {
    await evaluate(makeData())?.run({ requestRename: vi.fn() });
    expect(update).not.toHaveBeenCalled();
  });

  it("reports a failed move with the toast helper", async () => {
    const failure = new Error("nope");
    update.mockRejectedValueOnce(failure);
    await evaluate(makeData())?.run({ value: "spc_home", requestRename: vi.fn() });
    expect(toast.showMutationErrorToast).toHaveBeenCalledWith({
      error: failure,
      fallbackMessage: "Failed to move the thread.",
    });
  });
});

describe("useSpaceActionData", () => {
  function renderData(
    seed: ReturnType<typeof makeSidebarBootstrapResponse> | null,
  ) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    if (seed !== null) {
      queryClient.setQueryData(sidebarNavigationQueryKey(), seed);
    }
    return renderHook(() => useSpaceActionData(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });
  }

  it("maps thread ids to Space ids from the project and personal lists", () => {
    const { result } = renderData(
      makeSidebarBootstrapResponse({
        spaces: [WORK, HOME],
        projects: [
          makeProjectWithThreadsResponse({
            id: "proj_a",
            name: "Alpha",
            threads: [makeThreadListEntry({ id: "thr_in", spaceId: "spc_work" })],
          }),
        ],
        personalProject: makeProjectWithThreadsResponse({
          id: PERSONAL_PROJECT_ID,
          kind: "personal",
          name: "Personal",
          threads: [makeThreadListEntry({ id: "thr_out", spaceId: null })],
        }),
      }),
    );
    expect(result.current.threadSpaceIds).toEqual({
      thr_in: "spc_work",
      thr_out: null,
    });
    expect(result.current.projectNames).toEqual({ proj_a: "Alpha" });
    expect(result.current.spaces.map((space) => space.name)).toEqual([
      "Home",
      "Work",
    ]);
  });

  it("is empty before the navigation loads", () => {
    const { result } = renderData(null);
    expect(result.current.spaces).toEqual([]);
    expect(result.current.threadSpaceIds).toEqual({});
  });
});
