import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PERSONAL_PROJECT_ID } from "@bb/domain";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import {
  coldArchiveObsoleteFiles,
  coldThreadArchives,
  createConnection,
  createThread,
  deleteThread,
  migrate,
  noopNotifier,
  type DbConnection,
} from "../src/index.js";
import { FORK_ONLY_PUBLIC_MIGRATIONS } from "../src/migrate.fork.js";
import { rewindSpacesMigration } from "./helpers/rewind.fork.js";
import {
  dropEnvironmentHoldColumns,
  dropForkHistoryCopyIndex,
  dropPluginMarketplaceEnabledColumn,
  dropProjectFolderSchema,
  dropQueuedMessageRecheckAtColumn,
  dropServerAccessRouteTables,
  dropThreadRunStateTables,
  dropThreadSearchOrderIndex,
  rewindMachineTeardownRecoveryColumns,
  rewindThreadPurgeStartedColumn,
} from "./helpers/rewind.js";

const openConnections: DbConnection[] = [];

afterEach(() => {
  for (const db of openConnections.splice(0)) db.$client.close();
});

function migratedDatabase(): DbConnection {
  const db = createConnection(":memory:");
  openConnections.push(db);
  migrate(db);
  return db;
}

function seedThread(db: DbConnection): string {
  return createThread(db, noopNotifier, {
    projectId: PERSONAL_PROJECT_ID,
    providerId: "test-provider",
    status: "idle",
  }).id;
}

function seedArchive(
  db: DbConnection,
  threadId: string,
  overrides: Partial<typeof coldThreadArchives.$inferInsert> = {},
): void {
  db.insert(coldThreadArchives)
    .values({
      createdAt: 1,
      dataVersion: 1,
      digest: "digest",
      firstSequence: 1,
      formatVersion: 1,
      lastSequence: 2,
      relativePath: `cold-history/${threadId}/first.jsonl.gz`,
      rowCount: 2,
      state: "cold",
      threadId,
      uncompressedBytes: 10,
      updatedAt: 1,
      ...overrides,
    })
    .run();
}

function registeredPaths(db: DbConnection): string[] {
  return db
    .select({ relativePath: coldArchiveObsoleteFiles.relativePath })
    .from(coldArchiveObsoleteFiles)
    .all()
    .map((row) => row.relativePath)
    .sort();
}

describe("cold archive obsolete file registry triggers", () => {
  it("registers a path released by a restore commit and a path replaced by a later move", () => {
    const db = migratedDatabase();
    const threadId = seedThread(db);
    seedArchive(db, threadId);

    db.update(coldThreadArchives)
      .set({ relativePath: null, state: "hot" })
      .where(eq(coldThreadArchives.threadId, threadId))
      .run();
    expect(registeredPaths(db)).toEqual([
      `cold-history/${threadId}/first.jsonl.gz`,
    ]);
    expect(
      db.select().from(coldArchiveObsoleteFiles).get(),
    ).toMatchObject({
      deleteAttempts: 0,
      lastError: null,
      nextAttemptAt: 0,
      threadId,
    });

    db.update(coldThreadArchives)
      .set({
        relativePath: `cold-history/${threadId}/second.jsonl.gz`,
        state: "cold",
      })
      .where(eq(coldThreadArchives.threadId, threadId))
      .run();
    expect(registeredPaths(db)).toEqual([
      `cold-history/${threadId}/first.jsonl.gz`,
    ]);

    db.update(coldThreadArchives)
      .set({ relativePath: `cold-history/${threadId}/third.jsonl.gz` })
      .where(eq(coldThreadArchives.threadId, threadId))
      .run();
    expect(registeredPaths(db)).toEqual(
      [
        `cold-history/${threadId}/first.jsonl.gz`,
        `cold-history/${threadId}/second.jsonl.gz`,
      ].sort(),
    );
  });

  it("registers nothing when the path is unchanged or was already null", () => {
    const db = migratedDatabase();
    const threadId = seedThread(db);
    seedArchive(db, threadId);

    db.update(coldThreadArchives)
      .set({ state: "restoring", updatedAt: 2 })
      .where(eq(coldThreadArchives.threadId, threadId))
      .run();
    db.update(coldThreadArchives)
      .set({ relativePath: `cold-history/${threadId}/first.jsonl.gz` })
      .where(eq(coldThreadArchives.threadId, threadId))
      .run();
    db.update(coldThreadArchives)
      .set({ state: "failed" })
      .where(eq(coldThreadArchives.threadId, threadId))
      .run();
    expect(registeredPaths(db)).toEqual([]);

    db.update(coldThreadArchives)
      .set({ relativePath: null, state: "hot" })
      .where(eq(coldThreadArchives.threadId, threadId))
      .run();
    expect(registeredPaths(db)).toHaveLength(1);
    db.delete(coldArchiveObsoleteFiles).run();
    db.update(coldThreadArchives)
      .set({
        relativePath: `cold-history/${threadId}/second.jsonl.gz`,
        state: "cold",
      })
      .where(eq(coldThreadArchives.threadId, threadId))
      .run();
    expect(registeredPaths(db)).toEqual([]);
    db.update(coldThreadArchives)
      .set({ relativePath: null, state: "hot" })
      .where(eq(coldThreadArchives.threadId, threadId))
      .run();
    db.delete(coldArchiveObsoleteFiles).run();
    db.update(coldThreadArchives)
      .set({ updatedAt: 3 })
      .where(eq(coldThreadArchives.threadId, threadId))
      .run();
    expect(registeredPaths(db)).toEqual([]);
  });

  it("keeps one registry row when the same path is released twice", () => {
    const db = migratedDatabase();
    const threadId = seedThread(db);
    const path = `cold-history/${threadId}/first.jsonl.gz`;
    seedArchive(db, threadId, { relativePath: path });
    db.update(coldThreadArchives)
      .set({ relativePath: null, state: "hot" })
      .where(eq(coldThreadArchives.threadId, threadId))
      .run();
    db.update(coldArchiveObsoleteFiles)
      .set({ deleteAttempts: 3, lastError: "busy" })
      .run();
    db.update(coldThreadArchives)
      .set({ relativePath: path, state: "cold" })
      .where(eq(coldThreadArchives.threadId, threadId))
      .run();
    db.delete(coldThreadArchives)
      .where(eq(coldThreadArchives.threadId, threadId))
      .run();
    expect(db.select().from(coldArchiveObsoleteFiles).all()).toEqual([
      expect.objectContaining({
        deleteAttempts: 3,
        lastError: "busy",
        relativePath: path,
      }),
    ]);
  });

  it.each(["cold", "restoring", "failed"] as const)(
    "registers the path of a %s row when the thread row is deleted by cascade",
    (state) => {
      const db = migratedDatabase();
      expect(db.$client.pragma("foreign_keys", { simple: true })).toBe(1);
      const threadId = seedThread(db);
      seedArchive(db, threadId, { state });
      db.transaction((tx) => {
        deleteThread(tx, noopNotifier, threadId);
      });
      expect(
        db.select().from(coldThreadArchives).all(),
      ).toEqual([]);
      expect(registeredPaths(db)).toEqual([
        `cold-history/${threadId}/first.jsonl.gz`,
      ]);
    },
  );

  it("registers nothing when a hot row without a file is deleted", () => {
    const db = migratedDatabase();
    const threadId = seedThread(db);
    seedArchive(db, threadId, { relativePath: null, state: "hot" });
    db.transaction((tx) => {
      deleteThread(tx, noopNotifier, threadId);
    });
    expect(registeredPaths(db)).toEqual([]);
  });
});

describe("cold archive registry triggers", () => {
  it("exist by name after migrating, so a table rebuild that drops them fails here", () => {
    const db = migratedDatabase();
    const triggers = db.$client
      .prepare(
        "SELECT name, tbl_name AS tableName FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'cold_thread_archives' ORDER BY name",
      )
      .all();
    expect(triggers).toEqual([
      {
        name: "cold_thread_archives_after_delete",
        tableName: "cold_thread_archives",
      },
      {
        name: "cold_thread_archives_after_path_release",
        tableName: "cold_thread_archives",
      },
    ]);
  });
});

describe("migration 0161 over existing cold archive rows", () => {
  const migration = FORK_ONLY_PUBLIC_MIGRATIONS.find(
    (entry) => entry.tag === "0161_cold_archive_file_lifecycle",
  );

  it("releases the file of every hot row and keeps the files of other rows", () => {
    expect(migration).toBeDefined();
    const db = migratedDatabase();
    const hotThread = seedThread(db);
    const coldThread = seedThread(db);
    const failedThread = seedThread(db);
    db.$client.exec(
      "DROP TABLE cold_archive_obsolete_files; DROP TABLE cold_thread_archives;",
    );
    const legacySql = readFileSync(
      join(import.meta.dirname, "../drizzle/0160_cold_thread_archives.sql"),
      "utf8",
    );
    for (const statement of legacySql.split("--> statement-breakpoint")) {
      db.$client.exec(statement);
    }
    rewindSpacesMigration(db);
    dropThreadRunStateTables(db);
    rewindMachineTeardownRecoveryColumns(db);
    dropPluginMarketplaceEnabledColumn(db);
    dropQueuedMessageRecheckAtColumn(db);
    dropForkHistoryCopyIndex(db);
    dropEnvironmentHoldColumns(db);
    dropThreadSearchOrderIndex(db);
    dropProjectFolderSchema(db);
    dropServerAccessRouteTables(db);
    rewindThreadPurgeStartedColumn(db);
    db.$client.prepare("DELETE FROM __drizzle_migrations WHERE created_at >= ?").run(
      migration?.createdAt,
    );
    const insert = db.$client.prepare(
      `INSERT INTO cold_thread_archives (
        thread_id, format_version, data_version, digest, relative_path, state,
        row_count, first_sequence, last_sequence, uncompressed_bytes,
        created_at, updated_at
      ) VALUES (?, 1, 1, 'digest', ?, ?, 2, 1, 2, 10, 1, 1)`,
    );
    insert.run(hotThread, `cold-history/${hotThread}/hot.jsonl.gz`, "hot");
    insert.run(coldThread, `cold-history/${coldThread}/cold.jsonl.gz`, "cold");
    insert.run(
      failedThread,
      `cold-history/${failedThread}/failed.jsonl.gz`,
      "failed",
    );

    migrate(db);

    expect(db.$client.prepare("PRAGMA table_info(plugin_marketplaces)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "enabled" })]),
    );
    migrate(db);
    expect(
      db.$client.prepare("SELECT COUNT(*) AS count FROM __drizzle_migrations WHERE created_at = ?").get(1795123635524),
    ).toEqual({ count: 1 });

    expect(
      db
        .select({
          relativePath: coldThreadArchives.relativePath,
          state: coldThreadArchives.state,
          threadId: coldThreadArchives.threadId,
        })
        .from(coldThreadArchives)
        .orderBy(coldThreadArchives.state)
        .all(),
    ).toEqual([
      {
        relativePath: `cold-history/${coldThread}/cold.jsonl.gz`,
        state: "cold",
        threadId: coldThread,
      },
      {
        relativePath: `cold-history/${failedThread}/failed.jsonl.gz`,
        state: "failed",
        threadId: failedThread,
      },
      { relativePath: null, state: "hot", threadId: hotThread },
    ]);
    expect(registeredPaths(db)).toEqual([
      `cold-history/${hotThread}/hot.jsonl.gz`,
    ]);
    db.update(coldThreadArchives)
      .set({ relativePath: null, state: "hot" })
      .where(eq(coldThreadArchives.threadId, coldThread))
      .run();
    expect(registeredPaths(db)).toEqual(
      [
        `cold-history/${coldThread}/cold.jsonl.gz`,
        `cold-history/${hotThread}/hot.jsonl.gz`,
      ].sort(),
    );
  });
});
