import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { PERSONAL_PROJECT_ID } from "@bb/domain";
import type { DbConnection } from "../../src/connection.js";
import {
  createProject,
  deleteProject,
  ensurePersonalProject,
} from "../../src/data/projects.js";
import { upsertHost } from "../../src/data/hosts.js";
import {
  createSpace,
  deleteSpace,
  getSpaceById,
  listLockedSpaceIds,
  listSpaceProjectIds,
  listSpaces,
  listSpaceThreadSummaries,
  listSpaceThreads,
  replaceSpaceProjects,
  setSpaceArchived,
  setSpaceDirectoryRoot,
  updateSpace,
} from "../../src/data/spaces.fork.js";
import {
  createThread,
  getThread,
  listThreadsWithPendingInteractionState,
  markThreadDeleted,
  updateThread,
} from "../../src/data/threads.js";
import type { DbNotifier } from "../../src/notifier.js";
import { noopNotifier } from "../../src/notifier.js";
import { spaceThreadSummaries } from "../../src/schema.js";
import { createMigratedConnection } from "../../src/testing.js";

interface RecordingNotifier extends DbNotifier {
  projectCalls: string[];
  threadCalls: string[];
}

function recordingNotifier(): RecordingNotifier {
  const projectCalls: string[] = [];
  const threadCalls: string[] = [];
  return {
    ...noopNotifier,
    notifyProject(projectId, changes) {
      projectCalls.push(`${projectId}:${changes.join(",")}`);
    },
    notifyThread(threadId, changes) {
      threadCalls.push(`${threadId}:${changes.join(",")}`);
    },
    projectCalls,
    threadCalls,
  };
}

function setup() {
  const db = createMigratedConnection();
  const host = upsertHost(db, noopNotifier, { name: "space-host" });
  const { project } = createProject(db, noopNotifier, {
    name: "Space Project",
    source: { type: "local_path", hostId: host.id, path: "/tmp/space" },
  });
  return { db, project };
}

function requireCreated(db: DbConnection, name: string, brief?: string) {
  const result = createSpace(db, noopNotifier, {
    name,
    ...(brief === undefined ? {} : { brief }),
  });
  if (result.status !== "created") throw new Error("Expected Space");
  return result.space;
}

function addSummary(db: DbConnection, threadId: string, updatedAt: number) {
  db.insert(spaceThreadSummaries)
    .values({
      threadId,
      summary: `summary ${threadId}`,
      sourceTurnSeq: 1,
      outputHash: "hash",
      updatedAt,
    })
    .run();
}

describe("Space data", () => {
  it("creates with a spc_ id, trims the name and rejects a duplicate", () => {
    const { db } = setup();
    const created = requireCreated(db, "  Payments v2  ", "goal");
    expect(created.id).toMatch(/^spc_[a-z0-9]+$/u);
    expect(created).toMatchObject({
      name: "Payments v2",
      brief: "goal",
      briefUpdatedBy: null,
    });
    expect(createSpace(db, noopNotifier, { name: "Payments v2" })).toEqual({
      status: "duplicate",
      space: created,
    });
    expect(listSpaces(db).map((space) => space.name)).toEqual(["Payments v2"]);
  });

  it("updates the name and brief, tracks the editor and rejects a taken name", () => {
    const { db } = setup();
    const first = requireCreated(db, "First");
    const second = requireCreated(db, "Second");

    const edited = updateSpace(db, noopNotifier, {
      id: first.id,
      brief: "new brief",
      briefUpdatedBy: "thr_editor",
    });
    expect(edited).toMatchObject({
      status: "updated",
      space: { brief: "new brief", briefUpdatedBy: "thr_editor" },
    });

    const renamed = updateSpace(db, noopNotifier, {
      id: first.id,
      name: "Renamed",
    });
    expect(renamed).toMatchObject({
      status: "updated",
      space: { name: "Renamed", briefUpdatedBy: "thr_editor" },
    });

    const userEdit = updateSpace(db, noopNotifier, {
      id: first.id,
      brief: "user brief",
    });
    expect(userEdit).toMatchObject({
      status: "updated",
      space: { briefUpdatedBy: null },
    });

    expect(
      updateSpace(db, noopNotifier, { id: first.id, name: second.name }),
    ).toMatchObject({ status: "duplicate" });
    expect(
      updateSpace(db, noopNotifier, { id: "spc_missing", name: "x" }),
    ).toEqual({ status: "not_found" });
  });

  it("notifies the sidebar on create, update and delete, including an empty Space", () => {
    const { db } = setup();
    const notifier = recordingNotifier();
    const result = createSpace(db, notifier, { name: "Notify" });
    if (result.status !== "created") throw new Error("Expected Space");
    updateSpace(db, notifier, { id: result.space.id, brief: "b" });
    deleteSpace(db, notifier, { id: result.space.id });
    const expected = `${PERSONAL_PROJECT_ID}:threads-changed`;
    expect(notifier.projectCalls).toEqual([expected, expected, expected]);
  });

  it("deletes a Space: frees its threads, removes their summaries and notifies each thread", () => {
    const { db, project } = setup();
    const space = requireCreated(db, "Doomed");
    const other = requireCreated(db, "Other");
    const inSpace = createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
      spaceId: space.id,
    });
    const archivedInSpace = createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
      spaceId: space.id,
    });
    const inOther = createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
      spaceId: other.id,
    });
    for (const thread of [inSpace, archivedInSpace, inOther]) {
      addSummary(db, thread.id, 1);
    }
    const notifier = recordingNotifier();

    const result = deleteSpace(db, notifier, { id: space.id });

    expect(result?.space.id).toBe(space.id);
    expect([...(result?.threadIds ?? [])].sort()).toEqual(
      [inSpace.id, archivedInSpace.id].sort(),
    );
    expect(getSpaceById(db, space.id)).toBeNull();
    expect(getThread(db, inSpace.id)?.spaceId).toBeNull();
    expect(getThread(db, archivedInSpace.id)?.spaceId).toBeNull();
    expect(getThread(db, inOther.id)?.spaceId).toBe(other.id);
    expect(
      db
        .select({ threadId: spaceThreadSummaries.threadId })
        .from(spaceThreadSummaries)
        .all()
        .map((row) => row.threadId),
    ).toEqual([inOther.id]);
    expect(notifier.threadCalls.sort()).toEqual(
      [`${inSpace.id}:title-changed`, `${archivedInSpace.id}:title-changed`].sort(),
    );
    expect(deleteSpace(db, notifier, { id: space.id })).toBeNull();
  });

  it("lists Space threads and summaries by Space, excluding deleted threads and the given thread", () => {
    const { db, project } = setup();
    const space = requireCreated(db, "Members");
    const make = () =>
      createThread(db, noopNotifier, {
        projectId: project.id,
        providerId: "codex",
        spaceId: space.id,
      });
    const first = make();
    const second = make();
    const deleted = make();
    const outsider = createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
    });
    markThreadDeleted(db, noopNotifier, { threadId: deleted.id });
    addSummary(db, first.id, 5);
    addSummary(db, second.id, 9);
    addSummary(db, deleted.id, 10);
    addSummary(db, outsider.id, 11);

    expect(
      listSpaceThreads(db, space.id)
        .map((thread) => thread.id)
        .sort(),
    ).toEqual([first.id, second.id].sort());
    expect(
      listSpaceThreads(db, space.id, { excludeThreadId: first.id }).map(
        (thread) => thread.id,
      ),
    ).toEqual([second.id]);
    expect(
      listSpaceThreadSummaries(db, space.id).map((row) => row.threadId),
    ).toEqual([second.id, first.id]);
    expect(
      listSpaceThreadSummaries(db, space.id, { excludeThreadId: second.id }).map(
        (row) => row.threadId,
      ),
    ).toEqual([first.id]);
  });
});

describe("Space membership", () => {
  it("lists only visible threads and their summaries", () => {
    const { db, project } = setup();
    const space = requireCreated(db, "Visible only");
    const make = (visibility: "visible" | "hidden") =>
      createThread(db, noopNotifier, {
        projectId: project.id,
        providerId: "codex",
        spaceId: space.id,
        visibility,
      });
    const visible = make("visible");
    const hidden = make("hidden");
    addSummary(db, visible.id, 5);
    addSummary(db, hidden.id, 9);

    expect(listSpaceThreads(db, space.id).map((thread) => thread.id)).toEqual([
      visible.id,
    ]);
    expect(
      listSpaceThreadSummaries(db, space.id).map((row) => row.threadId),
    ).toEqual([visible.id]);
  });
});

describe("thread spaceId", () => {
  it("sets and clears spaceId through updateThread and deletes the summary row on change", () => {
    const { db, project } = setup();
    const space = requireCreated(db, "Move");
    const other = requireCreated(db, "Elsewhere");
    const thread = createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
    });

    expect(
      updateThread(db, noopNotifier, thread.id, { spaceId: space.id })?.spaceId,
    ).toBe(space.id);
    addSummary(db, thread.id, 1);

    updateThread(db, noopNotifier, thread.id, { spaceId: space.id });
    expect(db.select().from(spaceThreadSummaries).all()).toHaveLength(1);

    updateThread(db, noopNotifier, thread.id, { spaceId: other.id });
    expect(db.select().from(spaceThreadSummaries).all()).toHaveLength(0);

    addSummary(db, thread.id, 2);
    expect(
      updateThread(db, noopNotifier, thread.id, { spaceId: null })?.spaceId,
    ).toBeNull();
    expect(db.select().from(spaceThreadSummaries).all()).toHaveLength(0);
  });

  it("keeps the summary row when another field changes", () => {
    const { db, project } = setup();
    const space = requireCreated(db, "Keep");
    const thread = createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
      spaceId: space.id,
    });
    addSummary(db, thread.id, 1);
    updateThread(db, noopNotifier, thread.id, { title: "renamed" });
    expect(
      db
        .select()
        .from(spaceThreadSummaries)
        .where(eq(spaceThreadSummaries.threadId, thread.id))
        .all(),
    ).toHaveLength(1);
  });

  it("filters the thread list by spaceId", () => {
    const { db, project } = setup();
    const space = requireCreated(db, "Filter");
    const inSpace = createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
      spaceId: space.id,
    });
    createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
    });
    expect(
      listThreadsWithPendingInteractionState(db, { spaceId: space.id }).map(
        (thread) => thread.id,
      ),
    ).toEqual([inSpace.id]);
    expect(
      listThreadsWithPendingInteractionState(db, { spaceId: "spc_none" }),
    ).toEqual([]);
  });
});

describe("Space archive, directory root and allowed projects", () => {
  it("archives and unarchives a Space and notifies the sidebar", () => {
    const { db } = setup();
    const space = requireCreated(db, "Archive");
    const notifier = recordingNotifier();
    const notifyChanged = vi.spyOn(notifier, "notifyProject");

    const archived = setSpaceArchived(db, notifier, { id: space.id, archived: true });
    expect(archived?.archivedAt).not.toBeNull();
    expect(notifyChanged).toHaveBeenCalled();
    expect(
      setSpaceArchived(db, notifier, { id: space.id, archived: false })?.archivedAt,
    ).toBeNull();
    expect(setSpaceArchived(db, notifier, { id: "spc_none", archived: true })).toBeNull();
  });

  it("locks the root on a live project-less thread only and unlocks when it is deleted", () => {
    const { db, project } = setup();
    ensurePersonalProject(db);
    const space = requireCreated(db, "Lock");
    const other = requireCreated(db, "Other");
    createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
      spaceId: space.id,
    });
    expect(listLockedSpaceIds(db, [space.id, other.id]).size).toBe(0);
    expect(listLockedSpaceIds(db, [])).toEqual(new Set());

    const projectless = createThread(db, noopNotifier, {
      projectId: PERSONAL_PROJECT_ID,
      providerId: "codex",
      spaceId: space.id,
    });
    expect(listLockedSpaceIds(db, [space.id, other.id])).toEqual(
      new Set([space.id]),
    );
    expect(
      setSpaceDirectoryRoot(db, noopNotifier, { id: space.id, directoryRoot: "/a" }),
    ).toEqual({ status: "locked" });
    expect(
      setSpaceDirectoryRoot(db, noopNotifier, { id: space.id, directoryRoot: null }),
    ).toMatchObject({ status: "updated" });

    markThreadDeleted(db, noopNotifier, { threadId: projectless.id });
    expect(listLockedSpaceIds(db, [space.id]).size).toBe(0);
    const set = setSpaceDirectoryRoot(db, noopNotifier, {
      id: space.id,
      directoryRoot: "/a",
    });
    expect(set.status === "updated" && set.space.directoryRoot).toBe("/a");
    expect(
      setSpaceDirectoryRoot(db, noopNotifier, { id: "spc_none", directoryRoot: "/a" }),
    ).toEqual({ status: "not_found" });
  });

  it("replaces allowed projects, groups them per Space and drops a deleted project", () => {
    const { db, project } = setup();
    const host = upsertHost(db, noopNotifier, { name: "second-host" });
    const second = createProject(db, noopNotifier, {
      name: "Second",
      source: { type: "local_path", hostId: host.id, path: "/tmp/second" },
    }).project;
    const first = requireCreated(db, "First");
    const emptySpace = requireCreated(db, "Empty");

    expect(
      replaceSpaceProjects(db, noopNotifier, {
        id: first.id,
        projectIds: [second.id, project.id, project.id],
      }),
    ).toBe(true);
    expect(listSpaceProjectIds(db, [first.id, emptySpace.id])).toEqual(
      new Map([[first.id, [project.id, second.id].sort()]]),
    );
    replaceSpaceProjects(db, noopNotifier, { id: first.id, projectIds: [second.id] });
    expect(listSpaceProjectIds(db, [first.id]).get(first.id)).toEqual([second.id]);
    expect(
      replaceSpaceProjects(db, noopNotifier, { id: "spc_none", projectIds: [] }),
    ).toBe(false);

    deleteProject(db, noopNotifier, second.id);
    expect(listSpaceProjectIds(db, [first.id]).size).toBe(0);
  });
});
