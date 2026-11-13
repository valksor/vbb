import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { DbConnection } from "../../src/connection.js";
import { createProject } from "../../src/data/projects.js";
import { upsertHost } from "../../src/data/hosts.js";
import {
  createSpace,
  deleteSpace,
  getLatestTurnCompletedSequence,
  getSpaceThreadSummaryState,
  upsertSpaceThreadSummary,
} from "../../src/data/spaces.fork.js";
import { createThread, updateThread } from "../../src/data/threads.js";
import { noopNotifier } from "../../src/notifier.js";
import { events, spaceThreadSummaries } from "../../src/schema.js";
import { createMigratedConnection } from "../../src/testing.js";

function setup() {
  const db = createMigratedConnection();
  const host = upsertHost(db, noopNotifier, { name: "summary-host" });
  const { project } = createProject(db, noopNotifier, {
    name: "Summary Project",
    source: { type: "local_path", hostId: host.id, path: "/tmp/summary" },
  });
  const makeSpace = (name: string) => {
    const result = createSpace(db, noopNotifier, { name });
    if (result.status !== "created") throw new Error("Expected Space");
    return result.space;
  };
  const makeThread = (spaceId: string | null) =>
    createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
      spaceId,
    });
  return { db, makeSpace, makeThread };
}

function readSummary(db: DbConnection, threadId: string) {
  return (
    db
      .select()
      .from(spaceThreadSummaries)
      .where(eq(spaceThreadSummaries.threadId, threadId))
      .get() ?? null
  );
}

function upsert(
  db: DbConnection,
  args: {
    threadId: string;
    expectedSpaceId: string;
    summary?: string;
    sourceTurnSeq?: number;
    outputHash?: string;
  },
) {
  return upsertSpaceThreadSummary(db, {
    summary: "summary",
    sourceTurnSeq: 1,
    outputHash: "hash",
    ...args,
  });
}

describe("upsertSpaceThreadSummary", () => {
  it("inserts a row for a thread that is still in the expected Space", () => {
    const { db, makeSpace, makeThread } = setup();
    const space = makeSpace("Alpha");
    const thread = makeThread(space.id);

    expect(
      upsert(db, {
        threadId: thread.id,
        expectedSpaceId: space.id,
        summary: "Did the work.",
        sourceTurnSeq: 7,
        outputHash: "abc",
      }),
    ).toBe(true);

    expect(readSummary(db, thread.id)).toMatchObject({
      summary: "Did the work.",
      sourceTurnSeq: 7,
      outputHash: "abc",
    });
    expect(getSpaceThreadSummaryState(db, thread.id)).toEqual({
      outputHash: "abc",
      sourceTurnSeq: 7,
    });
  });

  it("writes nothing when the thread is in another Space or in none", () => {
    const { db, makeSpace, makeThread } = setup();
    const space = makeSpace("Alpha");
    const other = makeSpace("Beta");
    const moved = makeThread(space.id);
    const loose = makeThread(null);
    updateThread(db, noopNotifier, moved.id, { spaceId: other.id });

    expect(upsert(db, { threadId: moved.id, expectedSpaceId: space.id })).toBe(
      false,
    );
    expect(upsert(db, { threadId: loose.id, expectedSpaceId: space.id })).toBe(
      false,
    );
    expect(readSummary(db, moved.id)).toBeNull();
    expect(readSummary(db, loose.id)).toBeNull();
  });

  it("writes nothing after the Space is deleted", () => {
    const { db, makeSpace, makeThread } = setup();
    const space = makeSpace("Doomed");
    const thread = makeThread(space.id);
    deleteSpace(db, noopNotifier, { id: space.id });

    expect(upsert(db, { threadId: thread.id, expectedSpaceId: space.id })).toBe(
      false,
    );
    expect(readSummary(db, thread.id)).toBeNull();
  });

  it("skips a thread that does not exist without raising", () => {
    const { db, makeSpace } = setup();
    const space = makeSpace("Alpha");

    expect(upsert(db, { threadId: "thr_missing", expectedSpaceId: space.id })).toBe(
      false,
    );
    expect(db.select().from(spaceThreadSummaries).all()).toEqual([]);
  });

  it("replaces a row only with a newer source turn", () => {
    const { db, makeSpace, makeThread } = setup();
    const space = makeSpace("Alpha");
    const thread = makeThread(space.id);
    const base = { threadId: thread.id, expectedSpaceId: space.id };
    upsert(db, { ...base, summary: "first", sourceTurnSeq: 10, outputHash: "h10" });

    expect(
      upsert(db, { ...base, summary: "older", sourceTurnSeq: 5, outputHash: "h5" }),
    ).toBe(false);
    expect(
      upsert(db, { ...base, summary: "same", sourceTurnSeq: 10, outputHash: "h10b" }),
    ).toBe(false);
    expect(readSummary(db, thread.id)).toMatchObject({
      summary: "first",
      sourceTurnSeq: 10,
      outputHash: "h10",
    });

    expect(
      upsert(db, { ...base, summary: "newer", sourceTurnSeq: 11, outputHash: "h11" }),
    ).toBe(true);
    expect(readSummary(db, thread.id)).toMatchObject({
      summary: "newer",
      sourceTurnSeq: 11,
      outputHash: "h11",
    });
  });

  it("does not revive a summary that the move deleted, even with a newer turn", () => {
    const { db, makeSpace, makeThread } = setup();
    const space = makeSpace("Alpha");
    const thread = makeThread(space.id);
    upsert(db, { threadId: thread.id, expectedSpaceId: space.id });
    updateThread(db, noopNotifier, thread.id, { spaceId: null });
    expect(readSummary(db, thread.id)).toBeNull();

    expect(
      upsert(db, {
        threadId: thread.id,
        expectedSpaceId: space.id,
        sourceTurnSeq: 99,
      }),
    ).toBe(false);
    expect(readSummary(db, thread.id)).toBeNull();
  });
});

describe("getLatestTurnCompletedSequence", () => {
  it("returns the highest turn/completed sequence of the thread", () => {
    const { db, makeThread } = setup();
    const thread = makeThread(null);
    const other = makeThread(null);
    const insert = (threadId: string, sequence: number, type: string) =>
      db
        .insert(events)
        .values({
          id: `evt_${threadId}_${sequence}`,
          threadId,
          scopeKind: "turn",
          turnId: `turn-${sequence}`,
          sequence,
          type: type as "turn/completed",
          createdAt: sequence,
        })
        .run();
    expect(getLatestTurnCompletedSequence(db, thread.id)).toBeNull();
    insert(thread.id, 1, "turn/started");
    insert(thread.id, 2, "turn/completed");
    insert(thread.id, 3, "turn/started");
    insert(thread.id, 4, "turn/completed");
    insert(thread.id, 5, "turn/started");
    insert(other.id, 9, "turn/completed");

    expect(getLatestTurnCompletedSequence(db, thread.id)).toBe(4);
  });
});
