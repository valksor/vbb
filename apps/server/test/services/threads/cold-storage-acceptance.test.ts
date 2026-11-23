import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  coldArchiveObsoleteFiles,
  createThread,
  getThread,
  migrate,
} from "@bb/db";
import {
  corpusAvailable,
  listCorpusThreads,
  loadCorpusThread,
} from "@bb/test-helpers";
import { copyForkSourceHistory } from "../../../src/services/threads/thread-fork-history.js";
import { loadCorpusThreadIntoDb } from "../../provider-corpus/corpus-harness.js";
import { markThreadArchived } from "../../helpers/archived-thread.js";
import { requireArchiveRelativePath } from "../../helpers/cold-archive-path.js";
import {
  captureHistory,
  expectCapturePopulated,
  expectRecordedCapturePopulated,
  readArchiveRow,
  readRetainedOutputs,
  readSideTables,
  readStoredEvents,
  restoreThroughRoute,
  seedLargeOutputs,
  seedProviderHistory,
  seedThreadSideTables,
  SUPPORTED_PROVIDER_SHAPES,
} from "../../helpers/cold-acceptance.js";
import {
  closeDataDir,
  coldPath,
  createSourceFixture,
  moveThread,
  openDataDir,
  readEvents,
  restoreHistory,
  runColdDataDirCleanups,
  seedThread,
} from "../../helpers/cold-data-dir.js";
import {
  appendRecordedThread,
  RECORDED_PROVIDER_FIXTURES,
  seedRecordedHarnessContext,
} from "../../helpers/provider-recordings.js";
import { createTestProviderRegistry } from "../../helpers/provider-registry.js";
import { createTestAppHarness } from "../../helpers/test-app.js";

describe("cold storage round trip across provider event shapes", () => {
  it.each(SUPPORTED_PROVIDER_SHAPES)(
    "returns every public read and stored field unchanged for $providerId",
    async (shape) => {
      const harness = await createTestAppHarness({ fileBackedDb: true });
      try {
        const registry = await createTestProviderRegistry();
        const fixture = seedProviderHistory(harness, {
          ...shape,
          minimumEvents: 60,
        });
        seedThreadSideTables(harness, fixture);
        const before = await captureHistory(harness, {
          registry,
          threadId: fixture.threadId,
        });
        const sideTablesBefore = readSideTables(harness.db, fixture.threadId);
        expectCapturePopulated(before);
        expect(before.storedEvents.length).toBeGreaterThanOrEqual(60);

        const moved = await harness.deps.coldStorage.archiveThread(
          fixture.threadId,
        );

        expect(moved.status).toBe("moved");
        expect(moved.status === "moved" ? moved.movedRows : 0).toBeGreaterThan(
          0,
        );
        expect(readArchiveRow(harness.db, fixture.threadId)?.state).toBe(
          "cold",
        );
        expect(
          readStoredEvents(harness.db, fixture.threadId).length,
        ).toBeLessThan(before.storedEvents.length);
        expect(readSideTables(harness.db, fixture.threadId)).toEqual(
          sideTablesBefore,
        );

        await restoreThroughRoute(harness, fixture.threadId);
        const after = await captureHistory(harness, {
          registry,
          threadId: fixture.threadId,
        });

        expect(after.storedEvents).toEqual(before.storedEvents);
        expect(after).toEqual(before);
        expect(readSideTables(harness.db, fixture.threadId)).toEqual(
          sideTablesBefore,
        );
        expect(readArchiveRow(harness.db, fixture.threadId)?.state).toBe("hot");
      } finally {
        await harness.cleanup();
      }
    },
    120_000,
  );

  it("keeps multi-megabyte permanent and retained outputs exact through a move and restore", async () => {
    const harness = await createTestAppHarness({ fileBackedDb: true });
    try {
      const registry = await createTestProviderRegistry();
      const shape = SUPPORTED_PROVIDER_SHAPES[0]!;
      const fixture = seedProviderHistory(harness, {
        ...shape,
        minimumEvents: 20,
      });
      seedLargeOutputs(harness, {
        commandOutputBytes: 6 * 1024 * 1024,
        environmentId: fixture.environmentId,
        messageBytes: 3 * 1024 * 1024,
        providerThreadId: shape.providerThreadId,
        threadId: fixture.threadId,
      });
      const before = await captureHistory(harness, {
        registry,
        threadId: fixture.threadId,
      });
      const retainedBefore = readRetainedOutputs(harness.db, fixture.threadId);
      expect(
        before.storedEvents.some((row) => row.data.length > 3 * 1024 * 1024),
      ).toBe(true);
      expect(
        retainedBefore.some((row) => row.value.length > 5 * 1024 * 1024),
      ).toBe(true);

      const moved = await harness.deps.coldStorage.archiveThread(
        fixture.threadId,
      );

      expect(moved.status).toBe("moved");
      const archive = readArchiveRow(harness.db, fixture.threadId);
      expect(archive?.uncompressedBytes).toBeGreaterThan(3 * 1024 * 1024);
      const plaintext = gunzipSync(
        await readFile(
          join(harness.config.dataDir, requireArchiveRelativePath(archive!)),
        ),
      ).toString("utf8");
      expect(plaintext).toContain("permanent message text");
      const retainedOutput = retainedBefore.find(
        (row) => row.value.length > 5 * 1024 * 1024,
      );
      expect(plaintext).not.toContain(retainedOutput!.value);
      expect(plaintext.length).toBeLessThan(
        3 * 1024 * 1024 + retainedOutput!.value.length / 4,
      );
      expect(readRetainedOutputs(harness.db, fixture.threadId)).toEqual(
        retainedBefore,
      );

      await restoreThroughRoute(harness, fixture.threadId);
      const after = await captureHistory(harness, {
        registry,
        threadId: fixture.threadId,
      });
      expect(after.storedEvents).toEqual(before.storedEvents);
      expect(after).toEqual(before);
      expect(readRetainedOutputs(harness.db, fixture.threadId)).toEqual(
        retainedBefore,
      );
    } finally {
      await harness.cleanup();
    }
  }, 180_000);
});

describe("cold storage round trip over each provider's recorded event shapes", () => {
  it.each(RECORDED_PROVIDER_FIXTURES)(
    "returns every public read and stored field unchanged for the recorded $providerId threads",
    async (fixture) => {
      const harness = await createTestAppHarness({ fileBackedDb: true });
      try {
        const registry = await createTestProviderRegistry();
        const context = seedRecordedHarnessContext(harness);
        for (const cellFixture of fixture.cells) {
          const label = `${fixture.providerId}/${cellFixture.cell}`;
          const seeded = await appendRecordedThread(harness, context, {
            cell: cellFixture.cell,
            providerId: fixture.providerId,
          });
          for (const type of cellFixture.expectedTypes) {
            expect(seeded.storedEventTypes, label).toContain(type);
          }
          for (const type of cellFixture.expectedItemTypes) {
            expect(seeded.storedItemTypes, label).toContain(type);
          }
          seedThreadSideTables(harness, seeded);
          markThreadArchived(harness.db, seeded.threadId);
          const before = await captureHistory(harness, {
            registry,
            threadId: seeded.threadId,
          });
          const sideTablesBefore = readSideTables(harness.db, seeded.threadId);
          expectRecordedCapturePopulated(before);

          const moved = await harness.deps.coldStorage.archiveThread(
            seeded.threadId,
          );

          expect(moved.status, label).toBe("moved");
          expect(
            moved.status === "moved" ? moved.movedRows : 0,
            label,
          ).toBeGreaterThan(0);
          expect(readArchiveRow(harness.db, seeded.threadId)?.state).toBe(
            "cold",
          );
          expect(
            readStoredEvents(harness.db, seeded.threadId).length,
            label,
          ).toBeLessThan(before.storedEvents.length);
          expect(readSideTables(harness.db, seeded.threadId)).toEqual(
            sideTablesBefore,
          );

          await restoreThroughRoute(harness, seeded.threadId);
          const after = await captureHistory(harness, {
            registry,
            threadId: seeded.threadId,
          });

          expect(after.storedEvents, label).toEqual(before.storedEvents);
          expect(after, label).toEqual(before);
          expect(readSideTables(harness.db, seeded.threadId)).toEqual(
            sideTablesBefore,
          );
          expect(readArchiveRow(harness.db, seeded.threadId)?.state).toBe(
            "hot",
          );
        }
      } finally {
        await harness.cleanup();
      }
    },
    300_000,
  );
});

describe("cold storage round trip over provider corpus threads", () => {
  it.skipIf(!corpusAvailable())(
    "returns every public read and stored field unchanged for corpus threads of every provider",
    async () => {
      const registry = await createTestProviderRegistry();
      const manifestThreads = listCorpusThreads();
      const providers = [
        ...new Set(manifestThreads.map((thread) => thread.provider)),
      ];
      expect(providers.length).toBeGreaterThan(0);
      for (const provider of providers) {
        const candidates = listCorpusThreads({ provider })
          .filter((thread) => thread.events >= 5 && thread.events <= 5_000)
          .sort((left, right) => left.events - right.events);
        expect(candidates.length, provider).toBeGreaterThan(0);
        const picked = [
          ...new Set([
            candidates[0]!,
            candidates[Math.floor(candidates.length / 2)]!,
            candidates.at(-1)!,
          ]),
        ];
        for (const entry of picked) {
          const harness = await createTestAppHarness({ fileBackedDb: true });
          try {
            const loaded = loadCorpusThreadIntoDb(
              loadCorpusThread(entry.id),
              harness.db,
            );
            markThreadArchived(harness.db, loaded.thread.id);
            const before = await captureHistory(harness, {
              registry,
              threadId: loaded.thread.id,
            });

            const moved = await harness.deps.coldStorage.archiveThread(
              loaded.thread.id,
            );

            expect(moved.status, entry.id).toBe("moved");
            expect(
              moved.status === "moved" ? moved.movedRows : 0,
              entry.id,
            ).toBeGreaterThan(0);
            await restoreThroughRoute(harness, loaded.thread.id);
            const after = await captureHistory(harness, {
              registry,
              threadId: loaded.thread.id,
            });
            expect(after.storedEvents, entry.id).toEqual(before.storedEvents);
            expect(after, entry.id).toEqual(before);
          } finally {
            await harness.cleanup();
          }
        }
      }
    },
    30 * 60_000,
  );
});

describe("cold storage forks, claims and spend", () => {
  it("leaves a fork's copied history and every provider claim unchanged while its parent is cold", async () => {
    const harness = await createTestAppHarness({ fileBackedDb: true });
    try {
      const registry = await createTestProviderRegistry();
      const shape = SUPPORTED_PROVIDER_SHAPES[0]!;
      const parent = seedProviderHistory(harness, {
        ...shape,
        minimumEvents: 40,
      });
      seedThreadSideTables(harness, parent);
      const fork = createThread(harness.db, harness.hub, {
        environmentId: parent.environmentId,
        projectId: parent.projectId,
        providerId: shape.providerId,
        sourceThreadId: parent.threadId,
        startupContext: JSON.stringify({
          environmentIntent: {
            environmentId: parent.environmentId,
            type: "reuse",
          },
          fork: null,
          historyCopy: "copying",
          kind: "pending",
          startedOnBehalfOf: null,
          titleProvided: false,
        }),
        status: "pending",
      });
      const historyEndSequence = readStoredEvents(
        harness.db,
        parent.threadId,
      ).length;
      await copyForkSourceHistory(
        {
          coldStorage: harness.deps.coldStorage,
          db: harness.db,
          hub: harness.hub,
        },
        {
          fork,
          historyEndSequence,
          sourceThreadId: parent.threadId,
        },
      );
      markThreadArchived(harness.db, fork.id);
      const parentBefore = await captureHistory(harness, {
        registry,
        threadId: parent.threadId,
      });
      const forkState = () => ({
        stored: readStoredEvents(harness.db, fork.id),
        thread: getThread(harness.db, fork.id),
      });
      const forkBefore = forkState();
      const parentSideBefore = readSideTables(harness.db, parent.threadId);
      const forkSideBefore = readSideTables(harness.db, fork.id);
      expect(forkBefore.stored.length).toBeGreaterThan(0);

      const parentMove = await harness.deps.coldStorage.archiveThread(
        parent.threadId,
      );

      expect(parentMove.status).toBe("moved");
      expect(readArchiveRow(harness.db, fork.id)).toBeUndefined();
      expect(readSideTables(harness.db, parent.threadId)).toEqual(
        parentSideBefore,
      );
      expect(readSideTables(harness.db, fork.id)).toEqual(forkSideBefore);
      expect(forkState()).toEqual(forkBefore);
      expect(readArchiveRow(harness.db, parent.threadId)?.state).toBe("cold");

      const forkMove = await harness.deps.coldStorage.archiveThread(fork.id);
      expect(forkMove.status).toBe("moved");
      await restoreThroughRoute(harness, fork.id);
      await restoreThroughRoute(harness, parent.threadId);

      expect(
        await captureHistory(harness, { registry, threadId: parent.threadId }),
      ).toEqual(parentBefore);
      expect(forkState()).toEqual(forkBefore);
      expect(readSideTables(harness.db, parent.threadId)).toEqual(
        parentSideBefore,
      );
      expect(readSideTables(harness.db, fork.id)).toEqual(forkSideBefore);
      expect(getThread(harness.db, fork.id)?.sourceThreadId).toBe(
        parent.threadId,
      );
    } finally {
      await harness.cleanup();
    }
  }, 120_000);

  it("keeps attachments, session claims and spend rollups identical through a move and a restore", async () => {
    const harness = await createTestAppHarness({ fileBackedDb: true });
    try {
      const shape = SUPPORTED_PROVIDER_SHAPES[1]!;
      const fixture = seedProviderHistory(harness, {
        ...shape,
        minimumEvents: 30,
      });
      seedThreadSideTables(harness, fixture);
      const rollup = async () =>
        (
          await harness.app.request("/api/v1/spend/rollup?from=2026-09-01")
        ).json();
      const sideBefore = readSideTables(harness.db, fixture.threadId);
      const rollupBefore = await rollup();
      expect(sideBefore.attachments).toHaveLength(1);
      expect(sideBefore.spendDaily).toHaveLength(1);
      expect(sideBefore.providerSession).toMatchObject({
        kind: "owned",
        providerThreadId: shape.providerThreadId,
      });

      const moved = await harness.deps.coldStorage.archiveThread(
        fixture.threadId,
      );

      expect(moved.status).toBe("moved");
      expect(readSideTables(harness.db, fixture.threadId)).toEqual(sideBefore);
      expect(await rollup()).toEqual(rollupBefore);
      await restoreThroughRoute(harness, fixture.threadId);
      expect(readSideTables(harness.db, fixture.threadId)).toEqual(sideBefore);
      expect(await rollup()).toEqual(rollupBefore);
    } finally {
      await harness.cleanup();
    }
  }, 60_000);
});

describe("cold storage metadata-only reads", () => {
  it("leave a cold thread cold and keep its retention clock", async () => {
    const harness = await createTestAppHarness({ fileBackedDb: true });
    try {
      const shape = SUPPORTED_PROVIDER_SHAPES[0]!;
      const fixture = seedProviderHistory(harness, {
        ...shape,
        minimumEvents: 30,
      });
      seedThreadSideTables(harness, fixture);
      const moved = await harness.deps.coldStorage.archiveThread(
        fixture.threadId,
      );
      expect(moved.status).toBe("moved");
      const coldRow = readArchiveRow(harness.db, fixture.threadId);
      const hotRowsWhileCold = readStoredEvents(harness.db, fixture.threadId);
      expect(coldRow?.state).toBe("cold");
      const base = `/api/v1/threads/${fixture.threadId}`;
      const reads: { method: "GET" | "POST"; path: string }[] = [
        { method: "GET", path: base },
        { method: "GET", path: "/api/v1/threads?archived=true" },
        { method: "GET", path: "/api/v1/threads/search?query=Test" },
        { method: "GET", path: "/api/v1/spend/rollup?from=2026-09-01" },
        { method: "GET", path: `${base}/prompt-history` },
        { method: "POST", path: `${base}/pin` },
        { method: "POST", path: `${base}/unpin` },
        { method: "POST", path: `${base}/pin` },
      ];

      for (const read of reads) {
        const response = await harness.app.request(read.path, {
          method: read.method,
        });
        expect(response.status, `${read.method} ${read.path}`).toBeLessThan(
          400,
        );
      }

      const afterMetadata = readArchiveRow(harness.db, fixture.threadId);
      expect(afterMetadata).toEqual(coldRow);
      expect(readStoredEvents(harness.db, fixture.threadId)).toEqual(
        hotRowsWhileCold,
      );

      const historyRead = await harness.app.request(`${base}/events`);

      expect(historyRead.status).toBe(503);
      await harness.deps.coldStorage.waitForHistory(fixture.threadId);
      const afterHistory = readArchiveRow(harness.db, fixture.threadId);
      expect(afterHistory?.state).toBe("hot");
      expect(afterHistory?.lastHistoryAccessAt).not.toBe(
        coldRow?.lastHistoryAccessAt,
      );
    } finally {
      await harness.cleanup();
    }
  }, 60_000);
});

describe("cold storage across a schema upgrade", () => {
  afterEach(runColdDataDirCleanups);

  it("restores an archive written under migration 0160 after migrating to head and compares every field", async () => {
    const fixture = await createSourceFixture();
    const threadId = seedThread(fixture, "upgrade");
    const baseline = readEvents(fixture.db, threadId);
    await moveThread(fixture.service, threadId);
    const archived = fixture.db.$client
      .prepare(
        `SELECT thread_id, format_version, data_version, digest, relative_path, state,
          row_count, first_sequence, last_sequence, uncompressed_bytes, max_line_bytes,
          moved_bytes, restored_bytes, last_history_access_at, next_move_at,
          next_retry_at, last_failure, created_at, updated_at
         FROM cold_thread_archives WHERE thread_id = ?`,
      )
      .get(threadId) as Record<string, unknown>;
    expect(archived.state).toBe("cold");
    await fixture.service.dispose();
    const drizzleDir = join(
      import.meta.dirname,
      "../../../../../packages/db/drizzle",
    );
    const journal = JSON.parse(
      readFileSync(join(drizzleDir, "meta/_journal.json"), "utf8"),
    ) as { entries: { tag: string; when: number }[] };
    const firstLaterMigration = journal.entries.find(
      (entry) => entry.tag === "0161_cold_archive_file_lifecycle",
    );
    expect(firstLaterMigration).toBeDefined();
    fixture.db.$client.exec(
      "ALTER TABLE projects DROP COLUMN auto_decide; DROP INDEX threads_space_archived_deleted_idx; ALTER TABLE threads DROP COLUMN space_id; DROP TABLE space_projects; DROP TABLE space_thread_summaries; DROP TABLE spaces; DROP TABLE thread_run_states; DROP TABLE thread_turn_requests; ALTER TABLE hosts DROP COLUMN teardown_blocked_by_environment_id; ALTER TABLE hosts ADD COLUMN suspend_retry_at integer; ALTER TABLE plugin_marketplaces DROP COLUMN enabled; ALTER TABLE environments DROP COLUMN held_by; ALTER TABLE environments DROP COLUMN create_pending; DROP INDEX IF EXISTS queued_thread_messages_recheck_idx; ALTER TABLE queued_thread_messages DROP COLUMN recheck_at; DROP INDEX IF EXISTS threads_fork_history_copy_idx; DROP INDEX IF EXISTS threads_search_order_idx; DROP INDEX IF EXISTS environments_path_idx; DROP TABLE cold_archive_obsolete_files; DROP TABLE cold_thread_archives;",
    );
    for (const statement of readFileSync(
      join(drizzleDir, "0160_cold_thread_archives.sql"),
      "utf8",
    ).split("--> statement-breakpoint")) {
      fixture.db.$client.exec(statement);
    }
    const columns = Object.keys(archived);
    fixture.db.$client
      .prepare(
        `INSERT INTO cold_thread_archives (${columns.join(", ")}) VALUES (${columns
          .map(() => "?")
          .join(", ")})`,
      )
      .run(...(Object.values(archived) as (string | number | null)[]));
    fixture.db.$client
      .prepare("DELETE FROM __drizzle_migrations WHERE created_at >= ?")
      .run(firstLaterMigration!.when);
    const legacyColumns = (
      fixture.db.$client
        .prepare("PRAGMA table_info(cold_thread_archives)")
        .all() as { name: string }[]
    ).map((column) => column.name);
    expect(legacyColumns).not.toContain("move_attempts");
    expect(legacyColumns).not.toContain("last_failure_kind");

    migrate(fixture.db);

    const upgradedColumns = (
      fixture.db.$client
        .prepare("PRAGMA table_info(cold_thread_archives)")
        .all() as { name: string }[]
    ).map((column) => column.name);
    expect(upgradedColumns).toEqual(
      expect.arrayContaining(["move_attempts", "last_failure_kind"]),
    );
    const upgraded = fixture.db.$client
      .prepare(
        `SELECT ${columns.join(", ")} FROM cold_thread_archives WHERE thread_id = ?`,
      )
      .get(threadId);
    expect(upgraded).toEqual(archived);
    const relativePath = coldPath(fixture.db, threadId);
    await closeDataDir(fixture);
    const reopened = await openDataDir(fixture.dataDir);
    const release = reopened.service.acquireColdFileLease();

    await expect(restoreHistory(reopened.service, threadId)).resolves.toEqual({
      state: "ready",
    });

    expect(readEvents(reopened.db, threadId)).toEqual(baseline);
    expect(baseline.length).toBeGreaterThan(1);
    expect(
      reopened.db
        .select({ relativePath: coldArchiveObsoleteFiles.relativePath })
        .from(coldArchiveObsoleteFiles)
        .all()
        .map((row) => row.relativePath),
    ).toEqual([relativePath]);
    expect(existsSync(join(reopened.dataDir, relativePath))).toBe(true);
    release();
    expect(reopened.service.reclaimObsoleteFiles()).toEqual({
      deleted: 1,
      failed: 0,
      skippedForLease: false,
    });
    expect(existsSync(join(reopened.dataDir, relativePath))).toBe(false);
  }, 60_000);
});
