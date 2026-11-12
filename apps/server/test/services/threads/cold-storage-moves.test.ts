import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addColdStorageReturnedBytes,
  coldThreadArchives,
  countColdMoveCandidates,
  createConnection,
  createPendingInteraction,
  createProject,
  createQueuedThreadMessage,
  events,
  getColdStoragePolicy,
  listColdMoveCandidateThreadIds,
  noopNotifier,
  projectAttachmentBackfills,
  setColdStoragePolicy,
  threads,
  unarchiveThread,
  upsertHost,
  type DbConnection,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyMoveFailure,
  getCachedColdStorageStatus,
  getColdStorageStatus,
  moveRetryDelayMs,
  runColdStorageMoveSweep,
  updateColdStorageSettings,
} from "../../../src/services/threads/cold-storage-moves.fork.js";
import {
  createColdStorageService,
  requireThreadHistoryReady,
} from "../../../src/services/threads/cold-storage.js";
import { createArchivedThread } from "../../helpers/archived-thread.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const ARCHIVED_AT = 1_700_000_000_000;
const logger = {
  debug: () => {},
  error: () => {},
  info: () => {},
  warn: () => {},
};

interface Fixture {
  addThread(overrides?: { events?: boolean; status?: "idle" | "active" }): string;
  dataDir: string;
  db: DbConnection;
  deps: ReturnType<typeof deps>;
  dispose(): Promise<void>;
  projectId: string;
  service: ReturnType<typeof createColdStorageService>;
}

let fixtures: Fixture[] = [];

async function createFixture(): Promise<Fixture> {
  const dataDir = await mkdtemp(join(tmpdir(), "bb-cold-moves-"));
  const databasePath = join(dataDir, "bb.db");
  const template = createMigratedConnection();
  await writeFile(databasePath, template.$client.serialize());
  template.$client.close();
  const db = createConnection(databasePath);
  const host = upsertHost(db, noopNotifier, { name: "moves host" });
  const { project } = createProject(db, noopNotifier, {
    name: "moves",
    source: { hostId: host.id, path: "/tmp/moves", type: "local_path" },
  });
  db.insert(projectAttachmentBackfills)
    .values({
      attemptedAt: 0,
      inputCursor: 0,
      inputId: "",
      inputSequence: 0,
      phase: "done",
      projectId: project.id,
      threadCursor: "",
    })
    .run();
  const service = createColdStorageService({
    dataDir,
    databasePath,
    db,
    logger,
    notifyHistoryRewritten: () => {},
  });
  let counter = 0;
  const fixture: Fixture = {
    addThread: (overrides = {}) => {
      const thread = createArchivedThread(db, noopNotifier, {
        projectId: project.id,
        providerId: "provider",
      });
      db.update(threads)
        .set({
          archivedAt: ARCHIVED_AT + counter,
          status: overrides.status ?? "idle",
        })
        .where(eq(threads.id, thread.id))
        .run();
      counter += 1;
      if (overrides.events !== false) {
        db.insert(events)
          .values(
            [1, 2, 3].map((sequence) => ({
              createdAt: sequence,
              data: JSON.stringify({ message: `history ${sequence}` }),
              environmentId: null,
              id: `${thread.id}-${sequence}`,
              itemId: null,
              itemKind: null,
              parentToolCallId: null,
              providerThreadId: null,
              scopeKind: "thread" as const,
              sequence,
              threadId: thread.id,
              turnId: null,
              type: "system/error" as const,
            })),
          )
          .run();
      }
      return thread.id;
    },
    dataDir,
    db,
    deps: deps(db, service, dataDir),
    dispose: async () => {
      await service.dispose();
      db.$client.close();
      await rm(dataDir, { force: true, recursive: true });
    },
    projectId: project.id,
    service,
  };
  fixtures.push(fixture);
  return fixture;
}

function deps(
  db: DbConnection,
  service: ReturnType<typeof createColdStorageService>,
  dataDir: string,
) {
  return {
    coldStorage: service,
    config: { dataDir },
    db,
    logger,
  };
}

function sweepDeps(fixture: Fixture, reclaim = async () => {}) {
  return {
    coldStorage: fixture.service,
    config: { dataDir: fixture.dataDir },
    db: fixture.db,
    logger,
    reclaim,
  };
}

function candidates(
  fixture: Fixture,
  now: number,
  moveAfterDays: number | null = 7,
  respectBackoff = false,
): string[] {
  if (moveAfterDays === null) return [];
  return listColdMoveCandidateThreadIds(fixture.db, {
    limit: 50,
    moveAfterDays,
    now,
    respectBackoff,
  });
}

afterEach(async () => {
  const pending = fixtures;
  fixtures = [];
  await Promise.all(pending.map((fixture) => fixture.dispose()));
});

describe("cold storage eligibility", () => {
  it("expires exactly at the retention boundary and not a millisecond before", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    const boundary = ARCHIVED_AT + 7 * DAY_MS;
    expect(candidates(fixture, boundary - 1)).toEqual([]);
    expect(candidates(fixture, boundary)).toEqual([id]);
    expect(
      countColdMoveCandidates(fixture.db, {
        moveAfterDays: 7,
        now: boundary,
        respectBackoff: false,
      }),
    ).toBe(1);
    expect(
      countColdMoveCandidates(fixture.db, {
        moveAfterDays: 7,
        now: boundary - 1,
        respectBackoff: false,
      }),
    ).toBe(0);
  });

  it("honors a different number of days", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    expect(candidates(fixture, ARCHIVED_AT + 3 * DAY_MS, 3)).toEqual([id]);
    expect(candidates(fixture, ARCHIVED_AT + 3 * DAY_MS, 4)).toEqual([]);
  });

  const excluded: {
    apply: (fixture: Fixture, id: string) => void;
    excludesProject?: boolean;
    name: string;
  }[] = [
    {
      name: "a pinned thread",
      apply: (fixture, id) =>
        fixture.db
          .update(threads)
          .set({ pinnedAt: 1 })
          .where(eq(threads.id, id))
          .run(),
    },
    {
      name: "an unarchived thread",
      apply: (fixture, id) =>
        fixture.db
          .update(threads)
          .set({ archivedAt: null })
          .where(eq(threads.id, id))
          .run(),
    },
    {
      name: "a deleted thread",
      apply: (fixture, id) =>
        fixture.db
          .update(threads)
          .set({ deletedAt: 1 })
          .where(eq(threads.id, id))
          .run(),
    },
    {
      name: "an active thread",
      apply: (fixture, id) =>
        fixture.db
          .update(threads)
          .set({ status: "active" })
          .where(eq(threads.id, id))
          .run(),
    },
    {
      name: "a pending interaction",
      apply: (fixture, id) => {
        createPendingInteraction(fixture.db, {
          originKind: "plugin",
          payload: JSON.stringify({ kind: "plugin", title: "Confirm" }),
          pluginId: "plugin-moves",
          rendererId: "renderer-moves",
          threadId: id,
          turnId: null,
        });
      },
    },
    {
      name: "a queued message",
      apply: (fixture, id) => {
        createQueuedThreadMessage(fixture.db, noopNotifier, {
          content: [{ type: "text", text: "Queued", mentions: [] }],
          model: "gpt-5",
          payload: { kind: "inline" },
          permissionMode: "full",
          reasoningLevel: "medium",
          sendAt: null,
          senderThreadId: null,
          serviceTier: "default",
          systemNotice: null,
          threadId: id,
          waitingOn: null,
        });
      },
    },
    {
      name: "an open background task",
      apply: (fixture, id) => {
        fixture.db
          .insert(events)
          .values({
            createdAt: 6,
            data: JSON.stringify({ providerThreadId: "p" }),
            environmentId: null,
            id: `${id}-bg`,
            itemId: "bg-1",
            itemKind: "backgroundTask",
            parentToolCallId: null,
            providerThreadId: "p",
            scopeKind: "turn",
            sequence: 6,
            threadId: id,
            turnId: "turn",
            type: "item/started",
          })
          .run();
      },
    },
    {
      name: "a thread with an unprocessed usage event",
      apply: (fixture, id) => {
        fixture.db
          .insert(events)
          .values({
            createdAt: 7,
            data: JSON.stringify({}),
            environmentId: null,
            id: `${id}-usage`,
            itemId: null,
            itemKind: null,
            parentToolCallId: null,
            providerThreadId: null,
            scopeKind: "thread",
            sequence: 7,
            threadId: id,
            turnId: null,
            type: "thread/tokenUsage/updated",
          })
          .run();
      },
    },
    {
      excludesProject: true,
      name: "a project whose attachment backfill is not done",
      apply: (fixture) => {
        fixture.db
          .update(projectAttachmentBackfills)
          .set({ phase: "events" })
          .where(eq(projectAttachmentBackfills.projectId, fixture.projectId))
          .run();
      },
    },
    {
      excludesProject: true,
      name: "a project without an attachment backfill",
      apply: (fixture) => {
        fixture.db
          .delete(projectAttachmentBackfills)
          .where(eq(projectAttachmentBackfills.projectId, fixture.projectId))
          .run();
      },
    },
    {
      name: "a thread that already has cold history",
      apply: (fixture, id) => {
        fixture.db
          .insert(coldThreadArchives)
          .values({
            createdAt: 1,
            dataVersion: 1,
            digest: "d",
            firstSequence: 1,
            formatVersion: 1,
            lastSequence: 3,
            relativePath: "cold-history/x/y.jsonl.gz",
            rowCount: 3,
            state: "cold",
            threadId: id,
            uncompressedBytes: 1,
            updatedAt: 1,
          })
          .run();
      },
    },
  ];

  it.each(excluded)("never selects $name", async ({ apply, excludesProject }) => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    const control = fixture.addThread();
    const now = ARCHIVED_AT + 30 * DAY_MS;
    expect(candidates(fixture, now).sort()).toEqual([id, control].sort());
    apply(fixture, id);
    const expected = excludesProject === true ? [] : [control];
    expect(candidates(fixture, now)).toEqual(expected);
    expect(
      countColdMoveCandidates(fixture.db, {
        moveAfterDays: 7,
        now,
        respectBackoff: false,
      }),
    ).toBe(expected.length);
  });

  it("selects a thread whose spend cursor covers its usage events", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    fixture.db
      .insert(events)
      .values({
        createdAt: 7,
        data: JSON.stringify({}),
        environmentId: null,
        id: `${id}-usage`,
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        providerThreadId: null,
        scopeKind: "thread",
        sequence: 7,
        threadId: id,
        turnId: null,
        type: "thread/tokenUsage/updated",
      })
      .run();
    fixture.db.$client
      .prepare(
        `INSERT INTO thread_spend_cursor (thread_id, provider_thread_id, last_sequence, last_total_tokens, first_sequence, history_complete) VALUES (?, 'p', 7, 0, 1, 1)`,
      )
      .run(id);
    expect(candidates(fixture, ARCHIVED_AT + 30 * DAY_MS)).toEqual([id]);
  });

  it("selects a thread again once its background task has completed", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    const now = ARCHIVED_AT + 30 * DAY_MS;
    const taskEvent = (
      sequence: number,
      type: "item/started" | "item/backgroundTask/completed",
    ) =>
      fixture.db
        .insert(events)
        .values({
          createdAt: sequence,
          data: JSON.stringify({ providerThreadId: "p" }),
          environmentId: null,
          id: `${id}-bg-${sequence}`,
          itemId: "bg-1",
          itemKind: "backgroundTask",
          parentToolCallId: null,
          providerThreadId: "p",
          scopeKind: "turn",
          sequence,
          threadId: id,
          turnId: "turn",
          type,
        })
        .run();
    taskEvent(6, "item/started");
    expect(candidates(fixture, now)).toEqual([]);
    taskEvent(7, "item/backgroundTask/completed");
    expect(candidates(fixture, now)).toEqual([id]);
  });

  it("skips a thread with no stored events", async () => {
    const fixture = await createFixture();
    fixture.addThread({ events: false });
    expect(candidates(fixture, ARCHIVED_AT + 30 * DAY_MS)).toEqual([]);
  });

  it("starts a new retention period when a thread is archived again", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    const now = ARCHIVED_AT + 8 * DAY_MS;
    expect(candidates(fixture, now)).toEqual([id]);
    fixture.db
      .update(threads)
      .set({ archivedAt: null })
      .where(eq(threads.id, id))
      .run();
    fixture.db
      .update(threads)
      .set({ archivedAt: now })
      .where(eq(threads.id, id))
      .run();
    expect(candidates(fixture, now + 7 * DAY_MS - 1)).toEqual([]);
    expect(candidates(fixture, now + 7 * DAY_MS)).toEqual([id]);
  });

  it("resets the clock on a history read and not on a metadata read", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    const now = ARCHIVED_AT + 8 * DAY_MS;
    expect(candidates(fixture, now)).toEqual([id]);
    fixture.db.select().from(threads).where(eq(threads.id, id)).get();
    expect(
      fixture.db
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, id))
        .get(),
    ).toBeUndefined();
    const realNow = Date.now();
    requireThreadHistoryReady(fixture.service, id);
    const row = fixture.db
      .select()
      .from(coldThreadArchives)
      .where(eq(coldThreadArchives.threadId, id))
      .get();
    expect(row?.state).toBe("hot");
    expect(row?.lastHistoryAccessAt).toBeGreaterThanOrEqual(realNow);
    const read = row?.lastHistoryAccessAt ?? 0;
    expect(candidates(fixture, read + 7 * DAY_MS - 1)).toEqual([]);
    expect(candidates(fixture, read + 7 * DAY_MS)).toEqual([id]);
  });

  it("writes the access time only when it moves by more than a minute", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    const read = () =>
      fixture.db
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, id))
        .get()?.lastHistoryAccessAt;
    requireThreadHistoryReady(fixture.service, id);
    expect(read()).toBeGreaterThan(0);
    const recent = Date.now() - 30_000;
    fixture.db
      .update(coldThreadArchives)
      .set({ lastHistoryAccessAt: recent })
      .where(eq(coldThreadArchives.threadId, id))
      .run();
    requireThreadHistoryReady(fixture.service, id);
    expect(read()).toBe(recent);
    fixture.db
      .update(coldThreadArchives)
      .set({ lastHistoryAccessAt: Date.now() - 120_000 })
      .where(eq(coldThreadArchives.threadId, id))
      .run();
    requireThreadHistoryReady(fixture.service, id);
    expect(read()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("records no access for a thread that is not archived", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    fixture.db
      .update(threads)
      .set({ archivedAt: null })
      .where(eq(threads.id, id))
      .run();
    requireThreadHistoryReady(fixture.service, id);
    expect(
      fixture.db
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, id))
        .get(),
    ).toBeUndefined();
  });
});

describe("cold storage history access under a database lock", () => {
  it("serves the read when the access write hits a busy database", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    const locker = createConnection(join(fixture.dataDir, "bb.db"));
    try {
      fixture.db.$client.pragma("busy_timeout = 0");
      locker.$client.exec("BEGIN IMMEDIATE");
      expect(() => requireThreadHistoryReady(fixture.service, id)).not.toThrow();
      expect(
        fixture.db
          .select()
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, id))
          .get(),
      ).toBeUndefined();
      locker.$client.exec("ROLLBACK");
      requireThreadHistoryReady(fixture.service, id);
      expect(
        fixture.db
          .select()
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, id))
          .get()?.lastHistoryAccessAt,
      ).toBeGreaterThan(0);
    } finally {
      locker.$client.close();
    }
  });
});

describe("cold storage settings", () => {
  it("defaults to off with seven days and merges partial updates", async () => {
    const fixture = await createFixture();
    expect(getColdStoragePolicy(fixture.db)).toEqual({
      enabled: false,
      moveAfterDays: 7,
    });
    expect(updateColdStorageSettings(fixture.deps, { enabled: true })).toEqual({
      enabled: true,
      moveAfterDays: 7,
    });
    expect(
      updateColdStorageSettings(fixture.deps, { moveAfterDays: null }),
    ).toEqual({ enabled: true, moveAfterDays: null });
    expect(
      updateColdStorageSettings(fixture.deps, { moveAfterDays: 30 }),
    ).toEqual({ enabled: true, moveAfterDays: 30 });
  });

  it("rejects an invalid stored value and an invalid write loudly", async () => {
    const fixture = await createFixture();
    expect(() =>
      setColdStoragePolicy(fixture.db, { enabled: true, moveAfterDays: 0 }, 1),
    ).toThrow();
    fixture.db.$client
      .prepare(
        `INSERT INTO app_settings_values (key, value, updated_at) VALUES ('coldStoragePolicy', '{"enabled":"yes"}', 1)`,
      )
      .run();
    expect(() => getColdStoragePolicy(fixture.db)).toThrow(/malformed/);
  });
});

describe("cold storage mover", () => {
  it("does nothing while disabled and while retention is never", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    const now = ARCHIVED_AT + 30 * DAY_MS;
    expect(await runColdStorageMoveSweep(sweepDeps(fixture), now)).toMatchObject(
      { moved: 0, skipped: "disabled" },
    );
    setColdStoragePolicy(fixture.db, { enabled: true, moveAfterDays: null }, 1);
    expect(await runColdStorageMoveSweep(sweepDeps(fixture), now)).toMatchObject(
      { moved: 0, skipped: "never" },
    );
    expect(
      fixture.db
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, id))
        .get(),
    ).toBeUndefined();
    expect(fixture.db.select().from(events).all()).toHaveLength(3);
  });

  it("moves a bounded number of threads per run", async () => {
    const fixture = await createFixture();
    const ids = [1, 2, 3, 4, 5].map(() => fixture.addThread());
    setColdStoragePolicy(fixture.db, { enabled: true, moveAfterDays: 7 }, 1);
    const now = ARCHIVED_AT + 30 * DAY_MS;
    const first = await runColdStorageMoveSweep(sweepDeps(fixture), now);
    expect(first.moved).toBe(3);
    const cold = () =>
      fixture.db
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.state, "cold"))
        .all();
    expect(cold()).toHaveLength(3);
    const second = await runColdStorageMoveSweep(sweepDeps(fixture), now);
    expect(second.moved).toBe(2);
    expect(cold().map((row) => row.threadId).sort()).toEqual([...ids].sort());
    const third = await runColdStorageMoveSweep(sweepDeps(fixture), now);
    expect(third.moved).toBe(0);
  });

  it("does not move while a restore is running", async () => {
    const fixture = await createFixture();
    const first = fixture.addThread();
    const second = fixture.addThread();
    setColdStoragePolicy(fixture.db, { enabled: true, moveAfterDays: 7 }, 1);
    const outcome = await fixture.service.archiveThread(first);
    expect(outcome.status).toBe("moved");
    expect(fixture.service.request(first).state).toBe("restoring");
    expect(fixture.service.hasActiveRestore()).toBe(true);
    const result = await runColdStorageMoveSweep(
      sweepDeps(fixture),
      ARCHIVED_AT + 30 * DAY_MS,
    );
    expect(result).toMatchObject({ moved: 0, skipped: "restore-active" });
    expect(
      fixture.db
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, second))
        .get(),
    ).toBeUndefined();
    await fixture.service.waitForHistory(first);
    expect(fixture.service.hasActiveRestore()).toBe(false);
    const after = await runColdStorageMoveSweep(
      sweepDeps(fixture),
      ARCHIVED_AT + 30 * DAY_MS,
    );
    expect(after.moved).toBe(1);
  });

  it("records a fixed-category failure with doubling backoff that survives a restart and clears after a move", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    setColdStoragePolicy(fixture.db, { enabled: true, moveAfterDays: 7 }, 1);
    await writeFile(join(fixture.dataDir, "cold-history"), "blocked");
    const t0 = ARCHIVED_AT + 30 * DAY_MS;
    const first = await runColdStorageMoveSweep(sweepDeps(fixture), t0);
    expect(first).toMatchObject({ failed: 1, moved: 0 });
    const row = () =>
      fixture.db
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, id))
        .get();
    expect(row()).toMatchObject({
      lastFailureKind: "retryable",
      moveAttempts: 1,
      nextRetryAt: t0 + 5 * 60_000,
      state: "hot",
    });
    expect(row()?.lastFailure).toMatch(/^(io_error|unknown)$/);
    expect(fixture.db.select().from(events).all()).toHaveLength(3);

    const waiting = await runColdStorageMoveSweep(
      sweepDeps(fixture),
      t0 + 5 * 60_000 - 1,
    );
    expect(waiting).toMatchObject({ failed: 0, moved: 0 });
    expect(row()?.moveAttempts).toBe(1);

    const status = await getColdStorageStatus(fixture.deps, t0 + 1);
    expect(status.lastFailure).toEqual({
      attempts: 1,
      category: row()?.lastFailure,
      threadId: id,
    });
    expect(status.nextRetryAt).toBe(t0 + 5 * 60_000);
    expect(status.eligibleCount).toBe(1);
    expect(status.pendingMoveCount).toBe(0);

    const reopened = createConnection(join(fixture.dataDir, "bb.db"));
    try {
      expect(
        reopened
          .select()
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, id))
          .get(),
      ).toMatchObject({ moveAttempts: 1, nextRetryAt: t0 + 5 * 60_000 });
    } finally {
      reopened.$client.close();
    }

    const second = await runColdStorageMoveSweep(
      sweepDeps(fixture),
      t0 + 5 * 60_000,
    );
    expect(second.failed).toBe(1);
    expect(row()).toMatchObject({
      moveAttempts: 2,
      nextRetryAt: t0 + 5 * 60_000 + 10 * 60_000,
    });

    await rm(join(fixture.dataDir, "cold-history"), { force: true });
    const recovered = await runColdStorageMoveSweep(
      sweepDeps(fixture),
      t0 + 15 * 60_000,
    );
    expect(recovered.moved).toBe(1);
    expect(row()).toMatchObject({
      lastFailure: null,
      lastFailureKind: "retryable",
      moveAttempts: 0,
      nextRetryAt: null,
      state: "cold",
    });
    expect((await getColdStorageStatus(fixture.deps)).lastFailure).toBeNull();
  });

  async function coldArchiveFiles(dataDir: string): Promise<string[]> {
    try {
      const entries = await readdir(join(dataDir, "cold-history"), {
        recursive: true,
        withFileTypes: true,
      });
      return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  const stageChanges: {
    change: (fixture: Fixture, id: string, service: Fixture["service"]) => void;
    name: string;
  }[] = [
    {
      name: "the thread is pinned",
      change: (fixture, id) =>
        fixture.db
          .update(threads)
          .set({ pinnedAt: Date.now() })
          .where(eq(threads.id, id))
          .run(),
    },
    {
      name: "the history is read",
      change: (_fixture, id, service) => {
        requireThreadHistoryReady(service, id);
      },
    },
    {
      name: "cold storage is turned off",
      change: (fixture) =>
        setColdStoragePolicy(
          fixture.db,
          { enabled: false, moveAfterDays: 7 },
          Date.now(),
        ),
    },
  ];

  it.each(stageChanges)(
    "yields at the commit and leaves no file when $name after verification",
    async ({ change }) => {
      const fixture = await createFixture();
      const id = fixture.addThread();
      setColdStoragePolicy(fixture.db, { enabled: true, moveAfterDays: 7 }, 1);
      let armed = false;
      const service = createColdStorageService({
        dataDir: fixture.dataDir,
        databasePath: join(fixture.dataDir, "bb.db"),
        db: fixture.db,
        logger,
        notifyHistoryRewritten: () => {},
        onMoveStage: (stage) => {
          if (armed && stage === "verified") change(fixture, id, service);
        },
      });
      try {
        armed = true;
        await expect(
          service.archiveThread(id, { requireEligibility: true }),
        ).resolves.toEqual({ status: "yielded" });
        expect(await coldArchiveFiles(fixture.dataDir)).toEqual([]);
        expect(fixture.db.select().from(events).all()).toHaveLength(3);
        expect(
          fixture.db
            .select()
            .from(coldThreadArchives)
            .where(eq(coldThreadArchives.state, "cold"))
            .all(),
        ).toEqual([]);
        armed = false;
      } finally {
        await service.dispose();
      }
    },
  );

  it("moves the same thread when nothing changes after verification", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    setColdStoragePolicy(fixture.db, { enabled: true, moveAfterDays: 7 }, 1);
    await expect(
      fixture.service.archiveThread(id, { requireEligibility: true }),
    ).resolves.toMatchObject({ status: "moved" });
  });

  it("keeps an in-memory backoff when the failure record cannot be written", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    setColdStoragePolicy(fixture.db, { enabled: true, moveAfterDays: 7 }, 1);
    await writeFile(join(fixture.dataDir, "cold-history"), "blocked");
    fixture.db.$client.exec(
      `CREATE TRIGGER block_failure_record BEFORE INSERT ON cold_thread_archives
       BEGIN SELECT RAISE(ABORT, 'no failure rows'); END`,
    );
    const t0 = ARCHIVED_AT + 30 * DAY_MS;
    expect(await runColdStorageMoveSweep(sweepDeps(fixture), t0)).toMatchObject({
      failed: 1,
      moved: 0,
    });
    expect(
      fixture.db
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, id))
        .get(),
    ).toBeUndefined();
    expect(
      await runColdStorageMoveSweep(sweepDeps(fixture), t0 + 60_000),
    ).toMatchObject({ failed: 0, moved: 0 });
    expect(
      await runColdStorageMoveSweep(sweepDeps(fixture), t0 + 5 * 60_000),
    ).toMatchObject({ failed: 1 });
    expect(
      await runColdStorageMoveSweep(sweepDeps(fixture), t0 + 5 * 60_000 + 1),
    ).toMatchObject({ failed: 0 });
  });

  it("stops reporting a last failure once the thread is unarchived or the policy is off", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    setColdStoragePolicy(fixture.db, { enabled: true, moveAfterDays: 7 }, 1);
    await writeFile(join(fixture.dataDir, "cold-history"), "blocked");
    const t0 = ARCHIVED_AT + 30 * DAY_MS;
    await runColdStorageMoveSweep(sweepDeps(fixture), t0);
    expect((await getColdStorageStatus(fixture.deps, t0)).lastFailure).toMatchObject(
      { threadId: id },
    );
    setColdStoragePolicy(fixture.db, { enabled: false, moveAfterDays: 7 }, 2);
    const off = await getColdStorageStatus(fixture.deps, t0);
    expect(off.lastFailure).toBeNull();
    setColdStoragePolicy(fixture.db, { enabled: true, moveAfterDays: 7 }, 3);
    expect(unarchiveThread(fixture.db, noopNotifier, id)).not.toBeNull();
    const unarchived = await getColdStorageStatus(fixture.deps, t0);
    expect(unarchived.lastFailure).toBeNull();
    expect(unarchived.nextRetryAt).toBeNull();
    expect(
      fixture.db
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, id))
        .get(),
    ).toMatchObject({ lastFailure: null, moveAttempts: 0, nextRetryAt: null });
  });

  it("caps the backoff at one day", () => {
    expect(moveRetryDelayMs(1)).toBe(5 * 60_000);
    expect(moveRetryDelayMs(2)).toBe(10 * 60_000);
    expect(moveRetryDelayMs(30)).toBe(24 * 60 * 60_000);
  });

  it("classifies failures into fixed categories", () => {
    expect(classifyMoveFailure(Object.assign(new Error("x"), { code: "ENOSPC" }))).toBe(
      "insufficient_space",
    );
    expect(
      classifyMoveFailure(Object.assign(new Error("x"), { code: "SQLITE_FULL" })),
    ).toBe("insufficient_space");
    expect(
      classifyMoveFailure(Object.assign(new Error("x"), { code: "SQLITE_BUSY" })),
    ).toBe("database_error");
    expect(classifyMoveFailure(Object.assign(new Error("x"), { code: "EACCES" }))).toBe(
      "io_error",
    );
    expect(
      classifyMoveFailure(
        new Error("wrapped", {
          cause: Object.assign(new Error("x"), { code: "SQLITE_FULL" }),
        }),
      ),
    ).toBe("insufficient_space");
    expect(classifyMoveFailure(new Error("secret path /home/x"))).toBe("unknown");
  });
});

describe("cold storage status and reclamation", () => {
  it("reports moved and restored bytes, file sizes and the eligible count", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    fixture.addThread();
    const now = Date.now();
    fixture.db
      .update(threads)
      .set({ archivedAt: now - 8 * DAY_MS })
      .run();
    const before = await getColdStorageStatus(fixture.deps);
    expect(before).toMatchObject({
      coldThreadCount: 0,
      eligibleCount: 2,
      enabled: false,
      moveAfterDays: 7,
      movedBytes: 0,
      pendingMoveCount: 0,
      restoredBytes: 0,
    });
    expect(before.storage.databaseBytes).toBeGreaterThan(0);
    expect(before.storage.liveColdArchiveFiles).toBe(0);

    const outcome = await fixture.service.archiveThread(id);
    if (outcome.status !== "moved") throw new Error(outcome.status);
    const moved = await getColdStorageStatus(fixture.deps);
    expect(moved.coldThreadCount).toBe(1);
    expect(moved.eligibleCount).toBe(1);
    expect(moved.movedBytes).toBe(outcome.uncompressedBytes);
    expect(moved.restoredBytes).toBe(0);
    expect(moved.storage.liveColdArchiveFiles).toBe(1);
    expect(moved.storage.liveColdArchiveBytes).toBe(outcome.compressedBytes);
    expect(moved.storage.obsoleteColdArchiveFiles).toBe(0);

    expect(fixture.service.request(id).state).toBe("restoring");
    await fixture.service.waitForHistory(id);
    const restored = await getColdStorageStatus(fixture.deps);
    expect(restored.coldThreadCount).toBe(0);
    expect(restored.restoredBytes).toBe(outcome.uncompressedBytes);
    expect(restored.movedBytes).toBe(outcome.uncompressedBytes);
    expect(restored.storage.obsoleteColdArchiveFiles).toBeGreaterThanOrEqual(0);
  });

  it("serves a cached status for ten seconds and recomputes after a settings change", async () => {
    const fixture = await createFixture();
    fixture.addThread();
    const now = ARCHIVED_AT + 30 * DAY_MS;
    const first = await getCachedColdStorageStatus(fixture.deps, now);
    expect(first.eligibleCount).toBe(1);
    fixture.addThread();
    expect(
      (await getCachedColdStorageStatus(fixture.deps, now + 9_999))
        .eligibleCount,
    ).toBe(1);
    updateColdStorageSettings(fixture.deps, { enabled: true });
    expect(
      (await getCachedColdStorageStatus(fixture.deps, now + 9_999))
        .eligibleCount,
    ).toBe(2);
    fixture.addThread();
    expect(
      (await getCachedColdStorageStatus(fixture.deps, now + 10_000))
        .eligibleCount,
    ).toBe(2);
    expect(
      (await getCachedColdStorageStatus(fixture.deps, now + 20_000))
        .eligibleCount,
    ).toBe(3);
  });

  it("recomputes after a move", async () => {
    const fixture = await createFixture();
    const id = fixture.addThread();
    const now = ARCHIVED_AT + 30 * DAY_MS;
    expect((await getCachedColdStorageStatus(fixture.deps, now)).coldThreadCount).toBe(0);
    await fixture.service.archiveThread(id);
    expect((await getCachedColdStorageStatus(fixture.deps, now)).coldThreadCount).toBe(1);
  });

  it("reports Never as no eligible threads", async () => {
    const fixture = await createFixture();
    fixture.addThread();
    updateColdStorageSettings(fixture.deps, { moveAfterDays: null });
    const status = await getColdStorageStatus(fixture.deps);
    expect(status).toMatchObject({
      eligibleCount: 0,
      moveAfterDays: null,
      pendingMoveCount: 0,
    });
  });

  it("reclaims after a move in incremental mode and counts the returned bytes", async () => {
    const fixture = await createFixture();
    fixture.db.$client.pragma("auto_vacuum = INCREMENTAL");
    fixture.db.$client.exec("VACUUM");
    fixture.addThread();
    setColdStoragePolicy(fixture.db, { enabled: true, moveAfterDays: 7 }, 1);
    let calls = 0;
    const result = await runColdStorageMoveSweep(
      sweepDeps(fixture, async () => {
        calls += 1;
      }),
      ARCHIVED_AT + 30 * DAY_MS,
    );
    expect(result.moved).toBe(1);
    expect(calls).toBe(1);
    const status = await getColdStorageStatus(fixture.deps);
    expect(status.autoVacuumMode).toBe("incremental");
    addColdStorageReturnedBytes(fixture.db, 4096, 1);
    expect((await getColdStorageStatus(fixture.deps)).returnedBytes).toBeGreaterThanOrEqual(
      4096,
    );
  });

  it("never reclaims or converts a database without auto vacuum and reports it", async () => {
    const fixture = await createFixture();
    fixture.db.$client.pragma("auto_vacuum = NONE");
    fixture.db.$client.exec("VACUUM");
    fixture.addThread();
    setColdStoragePolicy(fixture.db, { enabled: true, moveAfterDays: 7 }, 1);
    let calls = 0;
    const result = await runColdStorageMoveSweep(
      sweepDeps(fixture, async () => {
        calls += 1;
      }),
      ARCHIVED_AT + 30 * DAY_MS,
    );
    expect(result.moved).toBe(1);
    expect(calls).toBe(0);
    const status = await getColdStorageStatus(fixture.deps);
    expect(status.autoVacuumMode).toBe("none");
    expect(status.returnedBytes).toBe(0);
    expect(fixture.db.$client.pragma("auto_vacuum", { simple: true })).toBe(0);
  });
});
