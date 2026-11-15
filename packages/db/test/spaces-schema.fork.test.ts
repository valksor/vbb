import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterEach, describe, expect, it } from "vitest";
import {
  createConnection,
  migrate,
  noopNotifier,
  type DbConnection,
} from "../src/index.js";
import { createProject } from "../src/data/projects.js";
import { upsertHost } from "../src/data/hosts.js";
import {
  createSpace,
  deleteSpace,
  listSpaceThreadSummaries,
  listSpaceThreads,
} from "../src/data/spaces.fork.js";
import {
  createThread,
  listThreadsWithPendingInteractionState,
} from "../src/data/threads.js";
import { FORK_ONLY_PUBLIC_MIGRATIONS } from "../src/migrate.fork.js";
import { createMigratedConnection } from "../src/testing.js";
import {
  applyPublicHistory,
  createForkHistory,
} from "./fixtures/fork-history.fork.js";

const bbLocalPublicCount = 148;
const migrationsFolder = join(import.meta.dirname, "../drizzle");
const spacesMigration = FORK_ONLY_PUBLIC_MIGRATIONS.find(
  (entry) => entry.tag === "0165_spaces",
);

const directoryProjectsMigration = FORK_ONLY_PUBLIC_MIGRATIONS.find(
  (entry) => entry.tag === "0166_spaces_directory_projects",
);

const autoDecideMigration = FORK_ONLY_PUBLIC_MIGRATIONS.find(
  (entry) => entry.tag === "0167_auto_decide",
);

const tempDirs: string[] = [];
const openConnections: DbConnection[] = [];

function open(): DbConnection {
  const root = mkdtempSync(join(tmpdir(), "vbb-spaces-migration-"));
  tempDirs.push(root);
  const db = createConnection(join(root, "bb.db"));
  openConnections.push(db);
  return db;
}

function publicLedgerCreatedAts(db: DbConnection): number[] {
  return db.$client
    .prepare<[], { createdAt: number }>(
      "SELECT created_at AS createdAt FROM __drizzle_migrations ORDER BY created_at",
    )
    .all()
    .map((row) => row.createdAt);
}

function tableNames(db: DbConnection): string[] {
  return db.$client
    .prepare<[], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    )
    .all()
    .map((row) => row.name);
}

afterEach(() => {
  for (const db of openConnections.splice(0)) {
    try {
      db.$client.close();
    } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("migration 0165_spaces", () => {
  it("is registered, followed by the fork-only public migrations 0166 and 0167", () => {
    expect(spacesMigration).toBeDefined();
    expect(directoryProjectsMigration).toBeDefined();
    expect(autoDecideMigration).toBeDefined();
    expect(FORK_ONLY_PUBLIC_MIGRATIONS.at(-1)?.tag).toBe("0167_auto_decide");
    const journalOrder = readMigrationFiles({ migrationsFolder }).map(
      (migration) => migration.folderMillis,
    );
    expect(journalOrder.at(-1)).toBe(autoDecideMigration?.createdAt);
    expect(Math.max(...journalOrder)).toBe(autoDecideMigration?.createdAt);
    expect(journalOrder.at(-2)).toBe(directoryProjectsMigration?.createdAt);
    expect(journalOrder.at(-3)).toBe(spacesMigration?.createdAt);
  });

  it("leaves existing thread rows with a null space_id on a database at the previous release", () => {
    const db = open();
    const migrations = readMigrationFiles({ migrationsFolder });
    const spacesIndex = migrations.findIndex(
      (migration) => migration.folderMillis === spacesMigration?.createdAt,
    );
    db.$client.exec(`
      CREATE TABLE __drizzle_migrations (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at numeric
      );
      CREATE TEMP TABLE bb_migration_existing_installation (existing INTEGER NOT NULL);
      INSERT INTO bb_migration_existing_installation (existing) VALUES (1);
      CREATE TEMP TABLE bb_migration_local_host (id TEXT PRIMARY KEY);
      CREATE TEMP TABLE bb_migration_queued_message_groups (
        id TEXT PRIMARY KEY,
        group_with_next INTEGER NOT NULL
      );
    `);
    applyPublicHistory(db, 0, spacesIndex);
    expect(tableNames(db)).not.toContain("spaces");
    db.$client
      .prepare(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('proj_old', 'Old', 1, 1)",
      )
      .run();
    db.$client
      .prepare(
        "INSERT INTO threads (id, project_id, provider_id, latest_attention_at, created_at, updated_at) VALUES ('thr_old', 'proj_old', 'codex', 1, 1, 1)",
      )
      .run();

    migrate(db);

    expect(
      db.$client
        .prepare("SELECT space_id AS spaceId FROM threads WHERE id = 'thr_old'")
        .get(),
    ).toEqual({ spaceId: null });
    expect(tableNames(db)).toEqual(
      expect.arrayContaining(["spaces", "space_thread_summaries"]),
    );
    expect(publicLedgerCreatedAts(db).at(-1)).toBe(
      autoDecideMigration?.createdAt,
    );
    expect(tableNames(db)).toContain("space_projects");
    expect(db.$client.pragma("foreign_key_check")).toEqual([]);
  });

  it("applies after the older fork history in order and stays stable on the next start", () => {
    const db = open();
    createForkHistory(db, 5, bbLocalPublicCount);

    migrate(db);
    const settled = publicLedgerCreatedAts(db);
    migrate(db);

    expect(settled.at(-1)).toBe(autoDecideMigration?.createdAt);
    expect(publicLedgerCreatedAts(db)).toEqual(settled);
    expect(tableNames(db)).toContain("spaces");
    expect(db.$client.pragma("foreign_key_check")).toEqual([]);
  });

  it("declares the foreign keys that set space_id to null and cascade summaries", () => {
    const db = createMigratedConnection();
    const threadKeys = db.$client
      .prepare<[], { from: string; table: string; on_delete: string }>(
        "SELECT \"from\", \"table\", on_delete FROM pragma_foreign_key_list('threads')",
      )
      .all();
    expect(threadKeys).toContainEqual({
      from: "space_id",
      table: "spaces",
      on_delete: "SET NULL",
    });
    const summaryKeys = db.$client
      .prepare<[], { from: string; table: string; on_delete: string }>(
        "SELECT \"from\", \"table\", on_delete FROM pragma_foreign_key_list('space_thread_summaries')",
      )
      .all();
    expect(summaryKeys).toContainEqual({
      from: "thread_id",
      table: "threads",
      on_delete: "CASCADE",
    });
  });

  it("sets space_id to null at the database level when a Space row is removed directly", () => {
    const db = createMigratedConnection();
    const host = upsertHost(db, noopNotifier, { name: "host" });
    const { project } = createProject(db, noopNotifier, {
      name: "p",
      source: { type: "local_path", hostId: host.id, path: "/tmp/fk" },
    });
    const created = createSpace(db, noopNotifier, { name: "Direct" });
    if (created.status !== "created") throw new Error("Expected Space");
    const thread = createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
      spaceId: created.space.id,
    });
    db.$client.prepare("DELETE FROM spaces WHERE id = ?").run(created.space.id);
    expect(
      db.$client
        .prepare("SELECT space_id AS spaceId FROM threads WHERE id = ?")
        .get(thread.id),
    ).toEqual({ spaceId: null });
  });
});

describe("Space query plans", () => {
  function plan(db: DbConnection, sql: string, params: unknown[]): string {
    return db.$client
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params)
      .map((row) => (row as { detail: string }).detail)
      .join("\n");
  }

  function capture(
    db: DbConnection,
    run: () => void,
    match: (sql: string) => boolean,
  ): { params: unknown[]; sql: string } {
    const raw = db.$client;
    const originalPrepare = raw.prepare.bind(raw);
    const found: { params: unknown[]; sql: string }[] = [];
    Object.defineProperty(raw, "prepare", {
      configurable: true,
      writable: true,
      value: (source: string) => {
        const statement = originalPrepare(source);
        for (const method of ["all", "get", "run"] as const) {
          const original = statement[method].bind(statement);
          Object.defineProperty(statement, method, {
            configurable: true,
            writable: true,
            value: (...params: unknown[]) => {
              if (match(source)) found.push({ params, sql: source });
              return original(...params);
            },
          });
        }
        return statement;
      },
    });
    try {
      run();
    } finally {
      Object.defineProperty(raw, "prepare", {
        configurable: true,
        writable: true,
        value: originalPrepare,
      });
    }
    const statement = found[0];
    if (!statement) throw new Error("Expected statement was not executed");
    return statement;
  }

  function seeded() {
    const db = createMigratedConnection();
    const host = upsertHost(db, noopNotifier, { name: "plan-host" });
    createProject(db, noopNotifier, {
      name: "plan",
      source: { type: "local_path", hostId: host.id, path: "/tmp/plan" },
    });
    const created = createSpace(db, noopNotifier, { name: "Plan" });
    if (created.status !== "created") throw new Error("Expected Space");
    return { db, spaceId: created.space.id };
  }

  it("serves the thread list spaceId filter from the space index", () => {
    const { db, spaceId } = seeded();
    const statement = capture(
      db,
      () => {
        listThreadsWithPendingInteractionState(db, { spaceId });
      },
      (sql) => sql.includes('from "threads"') && sql.includes("pending_interactions"),
    );
    expect(plan(db, statement.sql, statement.params)).toContain(
      "threads_space_archived_deleted_idx",
    );
  });

  it("serves the Space thread list and summary join from the space index", () => {
    const { db, spaceId } = seeded();
    const threadsStatement = capture(
      db,
      () => {
        listSpaceThreads(db, spaceId, { limit: 50 });
      },
      (sql) => sql.includes('from "threads"'),
    );
    expect(plan(db, threadsStatement.sql, threadsStatement.params)).toContain(
      "threads_space_archived_deleted_idx",
    );
    const summariesStatement = capture(
      db,
      () => {
        listSpaceThreadSummaries(db, spaceId);
      },
      (sql) => sql.includes('from "space_thread_summaries"'),
    );
    expect(
      plan(db, summariesStatement.sql, summariesStatement.params),
    ).toContain("threads_space_archived_deleted_idx");
  });

  it("serves the delete's summary cleanup and member update from the space index", () => {
    const { db, spaceId } = seeded();
    const cleanup = capture(
      db,
      () => {
        deleteSpace(db, noopNotifier, { id: spaceId });
      },
      (sql) => sql.includes('delete from "space_thread_summaries"'),
    );
    expect(plan(db, cleanup.sql, cleanup.params)).toContain(
      "threads_space_archived_deleted_idx",
    );
  });
});

describe("migration 0167_auto_decide", () => {
  it("gives existing project rows auto_decide true on a database at 0166", () => {
    const db = open();
    const migrations = readMigrationFiles({ migrationsFolder });
    const autoDecideIndex = migrations.findIndex(
      (migration) => migration.folderMillis === autoDecideMigration?.createdAt,
    );
    db.$client.exec(`
      CREATE TABLE __drizzle_migrations (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at numeric
      );
      CREATE TEMP TABLE bb_migration_existing_installation (existing INTEGER NOT NULL);
      INSERT INTO bb_migration_existing_installation (existing) VALUES (1);
      CREATE TEMP TABLE bb_migration_local_host (id TEXT PRIMARY KEY);
      CREATE TEMP TABLE bb_migration_queued_message_groups (
        id TEXT PRIMARY KEY,
        group_with_next INTEGER NOT NULL
      );
    `);
    applyPublicHistory(db, 0, autoDecideIndex);
    const columnsBefore = db.$client
      .prepare<[], { name: string }>("PRAGMA table_info(projects)")
      .all()
      .map((column) => column.name);
    expect(columnsBefore).not.toContain("auto_decide");
    db.$client
      .prepare(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('proj_old', 'Old', 1, 1)",
      )
      .run();

    migrate(db);

    expect(
      db.$client
        .prepare("SELECT auto_decide AS autoDecide FROM projects WHERE id = 'proj_old'")
        .get(),
    ).toEqual({ autoDecide: 1 });
    expect(publicLedgerCreatedAts(db).at(-1)).toBe(
      autoDecideMigration?.createdAt,
    );
    expect(db.$client.pragma("foreign_key_check")).toEqual([]);
  });

  it("reads true for a project inserted without the column on a fresh database", () => {
    const db = createMigratedConnection();
    db.$client
      .prepare(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('proj_new', 'New', 1, 1)",
      )
      .run();
    expect(
      db.$client
        .prepare("SELECT auto_decide AS autoDecide FROM projects WHERE id = 'proj_new'")
        .get(),
    ).toEqual({ autoDecide: 1 });
  });
});
