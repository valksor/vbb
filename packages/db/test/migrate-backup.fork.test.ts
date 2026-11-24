import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import {
  clearDbBackupProgress,
  readDbBackupProgress,
  writeDbBackupProgress,
} from "@bb/config/db-backup-progress";
import { parseDbBackupBundleManifest } from "@bb/config/db-backup-bundle";
import { restoreDbBackup } from "@bb/config/db-backup-restore";
import {
  clearDbBackupRestoring,
  formatDbBackupsDir,
  listDbBackups,
  readOwnDbBackupRestoreOwner,
  writeDbBackupRestoring,
} from "@bb/config/db-backups";
import { PERSONAL_PROJECT_ID } from "@bb/domain";
import {
  coldThreadArchives,
  createConnection,
  createThread,
  migrate,
  noopNotifier,
  type DbConnection,
} from "../src/index.js";
import { backupBeforeMigrate } from "../src/migrate-backup.fork.js";
import { FORK_ONLY_PUBLIC_MIGRATIONS } from "../src/migrate.fork.js";
import { createForkHistory } from "./fixtures/fork-history.fork.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(packageRoot, "..", "..");
const killChildScript = join(
  packageRoot,
  "test",
  "fixtures",
  "backup-child.fork.mjs",
);
const drizzleFolder = join(packageRoot, "drizzle");
const forkFolder = join(packageRoot, "drizzle-fork");
const context = {
  forkMigrationsFolder: forkFolder,
  migrationsFolder: drizzleFolder,
};
const LAST_UPSTREAM_IDX = 154;
const UPSTREAM_TAGS_AFTER_FORK_ONLY = [
  "0159_declare_project_sources_default_index",
  "0164_thankful_rattler",
  "0168_thread_run_state",
  "0169_resume_threads_general_setting",
  "0170_machine_teardown_recovery",
  "0171_plugin_marketplace_enabled",
  "0172_environment_holds_and_create_pending",
  "0173_queued_message_recheck_at",
  "0174_fork_history_copy_index",
  "0175_thread_search_order_index",
  "0176_environment_path_index",
  "0177_project_source_folders",
  "0178_server_access_routes",
  "0179_thread_purge_started",
];

const tempDirs: string[] = [];
const openConnections: DbConnection[] = [];

interface JournalEntry {
  idx: number;
  tag: string;
  when: number;
}

function readJournal(folder: string): JournalEntry[] {
  return (
    JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
      entries: JournalEntry[];
    }
  ).entries;
}

function readJournalHash(folder: string, index: number): string {
  const entry = readJournal(folder)[index];
  return createHash("sha256")
    .update(readFileSync(join(folder, `${entry?.tag}.sql`)))
    .digest("hex");
}

function makeDataDir(name = "data"): string {
  const root = mkdtempSync(join(tmpdir(), "vbb-backup-test-"));
  tempDirs.push(root);
  const dataDir = join(root, name);
  mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

function open(path: string): DbConnection {
  const db = createConnection(path);
  openConnections.push(db);
  return db;
}

function createUpstreamOnlyDatabase(dataDir: string): DbConnection {
  const db = open(join(dataDir, "bb.db"));
  migrate(db);
  for (const entry of FORK_ONLY_PUBLIC_MIGRATIONS) {
    db.$client
      .prepare("DELETE FROM __drizzle_migrations WHERE created_at = ?")
      .run(entry.createdAt);
  }
  return db;
}

function appliedCount(db: DbConnection): number {
  return (
    db.$client
      .prepare<[], { total: number }>(
        "SELECT COUNT(*) AS total FROM __drizzle_migrations",
      )
      .get()?.total ?? 0
  );
}

function backupFiles(dataDir: string): string[] {
  const directory = formatDbBackupsDir(dataDir);
  return existsSync(directory) ? readdirSync(directory).sort() : [];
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

describe("FORK_ONLY_PUBLIC_MIGRATIONS", () => {
  it("matches the public journal and the migration files", () => {
    const journal = readJournal(drizzleFolder);
    expect(FORK_ONLY_PUBLIC_MIGRATIONS.map((entry) => entry.tag)).toEqual(
      journal
        .filter(
          (entry) =>
            entry.idx > LAST_UPSTREAM_IDX &&
            !UPSTREAM_TAGS_AFTER_FORK_ONLY.includes(entry.tag),
        )
        .map((entry) => entry.tag),
    );
    for (const migration of FORK_ONLY_PUBLIC_MIGRATIONS) {
      const entry = journal.find(
        (candidate) => candidate.tag === migration.tag,
      );
      expect(entry?.when, migration.tag).toBe(migration.createdAt);
      const sql = readFileSync(join(drizzleFolder, `${migration.tag}.sql`));
      expect(
        createHash("sha256").update(sql).digest("hex"),
        migration.tag,
      ).toBe(migration.hash);
    }
  });
});

describe("backup before migrating", () => {
  it("copies an upstream-only database as the pinned pre-vbb copy before any change", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    const before = appliedCount(db);
    const schemaBefore = db.$client
      .prepare("SELECT sql FROM sqlite_master ORDER BY name")
      .all();

    const handle = backupBeforeMigrate(db, context);

    expect(appliedCount(db)).toBe(before);
    const files = backupFiles(dataDir).filter(
      (name) => name !== "in-progress.json",
    );
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^bb-pre-vbb-\d{8}T\d{6}Z\.db$/u);
    const copy = new Database(join(formatDbBackupsDir(dataDir), files[0]!), {
      readonly: true,
    });
    try {
      expect(
        copy
          .prepare("SELECT COUNT(*) AS total FROM __drizzle_migrations")
          .get(),
      ).toEqual({ total: before });
      expect(
        copy.prepare("SELECT sql FROM sqlite_master ORDER BY name").all(),
      ).toEqual(schemaBefore);
      expect(copy.pragma("quick_check")).toEqual([{ quick_check: "ok" }]);
    } finally {
      copy.close();
    }
    handle.complete();
    expect(backupFiles(dataDir)).toEqual(files);
  });

  it("restoring the pinned copy gives back the exact pre-vbb migration rows and schema", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    const rowsBefore = db.$client
      .prepare("SELECT hash, created_at FROM __drizzle_migrations ORDER BY id")
      .all();
    const schemaBefore = db.$client
      .prepare("SELECT name, sql FROM sqlite_master ORDER BY name")
      .all();
    backupBeforeMigrate(db, context).complete();
    const pinned = listDbBackups(dataDir).find(
      (entry) => entry.kind === "pinned",
    );
    expect(pinned).toBeDefined();
    db.$client.close();

    const restored = new Database(pinned!.path, { readonly: true });
    try {
      expect(
        restored
          .prepare(
            "SELECT hash, created_at FROM __drizzle_migrations ORDER BY id",
          )
          .all(),
      ).toEqual(rowsBefore);
      expect(
        restored
          .prepare("SELECT name, sql FROM sqlite_master ORDER BY name")
          .all(),
      ).toEqual(schemaBefore);
    } finally {
      restored.close();
    }
  });

  it("takes no backup for a fresh database, a memory database, or nothing pending", () => {
    const dataDir = makeDataDir();
    const fresh = open(join(dataDir, "bb.db"));
    migrate(fresh);
    expect(backupFiles(dataDir)).toEqual([]);

    migrate(fresh);
    expect(backupFiles(dataDir)).toEqual([]);

    const memory = createConnection(":memory:");
    openConnections.push(memory);
    migrate(memory);
    expect(backupFiles(dataDir)).toEqual([]);
  });

  it("takes a backup for a real legacy private history, then none once it is adopted", () => {
    const dataDir = makeDataDir();
    const db = open(join(dataDir, "bb.db"));
    createForkHistory(db, 2, 117);
    db.$client.exec("DELETE FROM __bb_fork_migrations");
    db.$client
      .prepare(
        "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
      )
      .run(
        "f162a056f845a9e712b63f50351f0651858c5659c6c2fc05cd063f49c15ca87f",
        1_789_631_822_477,
      );
    db.$client
      .prepare(
        "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
      )
      .run(readJournalHash(forkFolder, 1), 1_789_631_836_275);

    migrate(db);

    expect(backupFiles(dataDir)).toHaveLength(1);
    rmSync(formatDbBackupsDir(dataDir), { force: true, recursive: true });

    backupBeforeMigrate(db, context).complete();

    expect(backupFiles(dataDir)).toEqual([]);
    migrate(db);
    expect(backupFiles(dataDir)).toEqual([]);
  });

  it("takes a backup when a legacy private fork row still waits for adoption", () => {
    const dataDir = makeDataDir();
    const db = open(join(dataDir, "bb.db"));
    migrate(db);
    const [first] = readJournal(forkFolder);
    const hash = createHash("sha256")
      .update(readFileSync(join(forkFolder, `${first?.tag}.sql`)))
      .digest("hex");
    db.$client
      .prepare(
        "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
      )
      .run(hash, first?.when);

    backupBeforeMigrate(db, context).complete();

    expect(backupFiles(dataDir)).toHaveLength(1);
  });

  it("fails closed before any migration step when the backup cannot be written", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    const before = appliedCount(db);
    writeFileSync(join(dataDir, "vbb"), "a file where the directory belongs");

    expect(() => migrate(db)).toThrow(
      /Database backup failed in .*db-backups/u,
    );
    expect(appliedCount(db)).toBe(before);
  });

  it("reports a clear message and changes nothing when there is not enough space", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    const before = appliedCount(db);

    expect(() =>
      backupBeforeMigrate(db, context, {
        availableBytes: () => 1.2e9,
        sourceBytes: () => 3.4e9,
      }),
    ).toThrow(
      `Database backup needs 3.4 GB free in ${formatDbBackupsDir(dataDir)}; 1.2 GB available. Free space, then start vbb again.`,
    );
    expect(appliedCount(db)).toBe(before);
    expect(backupFiles(dataDir)).toEqual([]);
  });

  it("writes the pinned copy once and keeps it across later rolling backups", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    for (const entry of readJournal(drizzleFolder)) {
      if (!UPSTREAM_TAGS_AFTER_FORK_ONLY.includes(entry.tag)) continue;
      db.$client
        .prepare("DELETE FROM __drizzle_migrations WHERE created_at = ?")
        .run(entry.when);
    }
    let tick = 0;
    const now = (): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++));
    backupBeforeMigrate(db, context, { now }).complete();
    const pinnedName = backupFiles(dataDir)[0];
    expect(pinnedName).toMatch(/^bb-pre-vbb-/u);
    const restore = (index: number): void => {
      const entry = FORK_ONLY_PUBLIC_MIGRATIONS.at(index);
      db.$client
        .prepare(
          "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
        )
        .run(entry?.hash, entry?.createdAt);
    };

    restore(0);
    backupBeforeMigrate(db, context, { now }).complete();
    restore(1);
    backupBeforeMigrate(db, context, { now }).complete();

    const entries = listDbBackups(dataDir);
    expect(entries.filter((entry) => entry.kind === "pinned")).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === "rolling")).toHaveLength(1);
    expect(entries[0]?.name).toBe(pinnedName);
    expect(entries[1]?.name).toMatch(/-0156_broken_lockheed\.db$/u);
  });

  it("keeps the pre-failure rolling copy and does not pile up copies across failed starts", () => {
    const dataDir = makeDataDir();
    const db = open(join(dataDir, "bb.db"));
    migrate(db);
    db.$client
      .prepare("DELETE FROM __drizzle_migrations WHERE created_at = ?")
      .run(FORK_ONLY_PUBLIC_MIGRATIONS.at(-1)?.createdAt);
    let copies = 0;
    const countingVacuum = (target: DbConnection, path: string): void => {
      copies += 1;
      target.$client.prepare("VACUUM INTO ?").run(path);
    };
    let tick = 0;
    const now = (): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++));

    backupBeforeMigrate(db, context, { now, vacuumInto: countingVacuum });
    const afterFirstFailure = backupFiles(dataDir);
    backupBeforeMigrate(db, context, { now, vacuumInto: countingVacuum });
    const afterSecondFailure = backupFiles(dataDir);

    expect(copies).toBe(1);
    expect(afterFirstFailure).toContain("in-progress.json");
    expect(afterSecondFailure).toEqual(afterFirstFailure);
    backupBeforeMigrate(db, context, {
      now,
      vacuumInto: countingVacuum,
    }).complete();
    expect(copies).toBe(1);
    expect(backupFiles(dataDir)).toEqual(
      afterFirstFailure.filter((name) => name !== "in-progress.json"),
    );
  });

  it("reuses the pinned pre-vbb copy after a failed first migration and takes no second copy", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    let copies = 0;
    const countingVacuum = (target: DbConnection, path: string): void => {
      copies += 1;
      target.$client.prepare("VACUUM INTO ?").run(path);
    };

    backupBeforeMigrate(db, context, { vacuumInto: countingVacuum });
    const afterFailure = backupFiles(dataDir);
    backupBeforeMigrate(db, context, { vacuumInto: countingVacuum });

    expect(copies).toBe(1);
    expect(
      afterFailure.filter((name) => name.startsWith("bb-pre-vbb-")),
    ).toHaveLength(1);
    expect(afterFailure).toContain("in-progress.json");
    expect(backupFiles(dataDir)).toEqual(afterFailure);

    backupBeforeMigrate(db, context, { vacuumInto: countingVacuum }).complete();

    expect(copies).toBe(1);
    expect(backupFiles(dataDir)).toEqual(
      afterFailure.filter((name) => name !== "in-progress.json"),
    );
    expect(listDbBackups(dataDir).map((entry) => entry.kind)).toEqual([
      "pinned",
    ]);
  });

  it("takes a fresh backup for each of two successful upgrades at the same public tag", () => {
    const dataDir = makeDataDir();
    const db = open(join(dataDir, "bb.db"));
    migrate(db);
    const lastCreatedAt = FORK_ONLY_PUBLIC_MIGRATIONS.at(-1)?.createdAt;
    const dropLastRow = (): void => {
      db.$client
        .prepare("DELETE FROM __drizzle_migrations WHERE created_at = ?")
        .run(lastCreatedAt);
    };
    let copies = 0;
    const countingVacuum = (target: DbConnection, path: string): void => {
      copies += 1;
      target.$client.prepare("VACUUM INTO ?").run(path);
    };
    let tick = 0;
    const now = (): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++));
    const options = { now, vacuumInto: countingVacuum };

    dropLastRow();
    backupBeforeMigrate(db, context, options).complete();
    dropLastRow();
    backupBeforeMigrate(db, context, options).complete();
    const firstCopy = backupFiles(dataDir);
    dropLastRow();
    backupBeforeMigrate(db, context, options).complete();

    expect(copies).toBe(3);
    const secondCopy = backupFiles(dataDir);
    const pinnedOf = (names: string[]): string[] =>
      names.filter((name) => name.startsWith("bb-pre-vbb-"));
    const rollingOf = (names: string[]): string[] =>
      names.filter((name) => !name.startsWith("bb-pre-vbb-"));
    expect(secondCopy).toHaveLength(2);
    expect(pinnedOf(secondCopy)).toEqual(pinnedOf(firstCopy));
    expect(rollingOf(secondCopy)).toHaveLength(1);
    expect(rollingOf(secondCopy)).not.toEqual(rollingOf(firstCopy));
  });

  it("does not reuse a rolling copy that the in-progress file does not name", () => {
    const dataDir = makeDataDir();
    const db = open(join(dataDir, "bb.db"));
    migrate(db);
    db.$client
      .prepare("DELETE FROM __drizzle_migrations WHERE created_at = ?")
      .run(FORK_ONLY_PUBLIC_MIGRATIONS.at(-1)?.createdAt);
    let tick = 0;
    const now = (): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++));
    backupBeforeMigrate(db, context, { now });
    const directory = formatDbBackupsDir(dataDir);
    writeFileSync(
      join(directory, "in-progress.json"),
      `${JSON.stringify({ rolling: "bb-20990101T000000Z-gone.db" })}\n`,
    );

    backupBeforeMigrate(db, context, { now }).complete();

    const files = backupFiles(dataDir);
    expect(files).toHaveLength(2);
    expect(files[0]).toMatch(/^bb-2026/u);
    expect(files[1]).toMatch(/^bb-pre-vbb-2026/u);
  });

  it("clears a stale in-progress file once nothing is pending", () => {
    const dataDir = makeDataDir();
    const db = open(join(dataDir, "bb.db"));
    migrate(db);
    const directory = formatDbBackupsDir(dataDir);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, "in-progress.json"),
      `${JSON.stringify({ rolling: "bb-20990101T000000Z-gone.db" })}\n`,
    );

    backupBeforeMigrate(db, context).complete();

    expect(backupFiles(dataDir)).toEqual([]);
  });

  it("writes the verifying phase before the integrity check", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    const phases: (string | undefined)[] = [];

    backupBeforeMigrate(db, context, {
      verifyBackup: () => {
        phases.push(readDbBackupProgress(dataDir)?.phase);
      },
    }).complete();

    expect(phases).toEqual(["verifying"]);
    expect(readDbBackupProgress(dataDir)).toBeNull();
  });

  it("keeps a live backup's partial file when its progress file names a running process", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    const directory = formatDbBackupsDir(dataDir);
    mkdirSync(directory, { recursive: true });
    const foreignPartial = join(directory, "bb-pre-vbb-other.db.partial");
    writeFileSync(foreignPartial, "someone else is writing this");
    writeDbBackupProgress(dataDir, {
      partialPath: foreignPartial,
      phase: "copying",
      pid: process.pid,
      targetBytes: 10,
    });

    backupBeforeMigrate(db, context).complete();

    expect(existsSync(foreignPartial)).toBe(true);
  });

  it("removes a dead backup's partial file", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    const directory = formatDbBackupsDir(dataDir);
    mkdirSync(directory, { recursive: true });
    const deadPartial = join(directory, "bb-pre-vbb-dead.db.partial");
    writeFileSync(deadPartial, "left by a killed process");
    const finished = spawnSync(process.execPath, ["-e", ""]);
    writeDbBackupProgress(dataDir, {
      partialPath: deadPartial,
      phase: "copying",
      pid: finished.pid,
      targetBytes: 10,
    });

    backupBeforeMigrate(db, context).complete();

    expect(existsSync(deadPartial)).toBe(false);
  });

  it("logs a warning and does not throw when cleanup fails after a successful migration", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    const directory = formatDbBackupsDir(dataDir);
    mkdirSync(directory, { mode: 0o700, recursive: true });
    writeFileSync(join(directory, "bb-20200101T000000Z-0001_old.db"), "old");
    const warnings: string[] = [];

    const handle = backupBeforeMigrate(db, context, {
      warn: (message) => warnings.push(message),
    });
    chmodSync(directory, 0o500);
    try {
      expect(() => handle.complete()).not.toThrow();
    } finally {
      chmodSync(directory, 0o700);
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      `Could not clean up database backups in ${directory}`,
    );
  });

  it("never leaves a final-name file after a failed or killed backup and clears leftovers", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    const directory = formatDbBackupsDir(dataDir);

    expect(() =>
      backupBeforeMigrate(db, context, {
        vacuumInto: (_db, target) => {
          writeFileSync(target, "half a copy");
          throw new Error("disk went away");
        },
      }),
    ).toThrow(/disk went away/u);
    expect(backupFiles(dataDir)).toEqual([]);

    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "bb-pre-vbb-killed.db.partial"), "leftover");
    backupBeforeMigrate(db, context).complete();
    expect(
      backupFiles(dataDir).filter((name) => name.endsWith(".partial")),
    ).toEqual([]);
    expect(backupFiles(dataDir)).toHaveLength(1);
    clearDbBackupProgress(dataDir);
  });

  it("binds the target path, so a quote in the data dir path is safe", () => {
    const dataDir = makeDataDir("it's a data dir");
    const db = createUpstreamOnlyDatabase(dataDir);

    backupBeforeMigrate(db, context).complete();

    expect(backupFiles(dataDir)).toHaveLength(1);
  });

  it("sets 0700 on the backup dir, including an existing one, and 0600 on each copy", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    const directory = formatDbBackupsDir(dataDir);
    mkdirSync(directory, { recursive: true, mode: 0o755 });

    backupBeforeMigrate(db, context).complete();

    expect(statSync(directory).mode & 0o777).toBe(0o700);
    const [name] = backupFiles(dataDir);
    expect(statSync(join(directory, name!)).mode & 0o777).toBe(0o600);
  });
});

function createForkMigratedDatabase(dataDir: string): DbConnection {
  const db = open(join(dataDir, "bb.db"));
  migrate(db);
  db.$client
    .prepare("DELETE FROM __drizzle_migrations WHERE created_at = ?")
    .run(FORK_ONLY_PUBLIC_MIGRATIONS.at(-2)?.createdAt);
  return db;
}

describe("the first backup of a data directory", () => {
  it("is the pinned copy for a database that already has fork migrations", () => {
    const dataDir = makeDataDir();
    const db = open(join(dataDir, "bb.db"));
    createForkHistory(db, 5, 148);

    backupBeforeMigrate(db, context).complete();

    const entries = listDbBackups(dataDir);
    expect(entries.map((entry) => entry.kind)).toEqual(["pinned"]);
    expect(entries[0]?.name).toMatch(/^bb-pre-vbb-\d{8}T\d{6}Z\.db$/u);
  });

  it("is the pinned copy for a database vbb already migrated, and later copies are rolling", () => {
    const dataDir = makeDataDir();
    const db = createForkMigratedDatabase(dataDir);
    let tick = 0;
    const now = (): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++));
    const restore = (): void => {
      const entry = FORK_ONLY_PUBLIC_MIGRATIONS.at(-2);
      db.$client
        .prepare(
          "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
        )
        .run(entry?.hash, entry?.createdAt);
    };

    backupBeforeMigrate(db, context, { now }).complete();
    const pinnedName = backupFiles(dataDir)[0];
    expect(pinnedName).toMatch(/^bb-pre-vbb-/u);
    restore();
    db.$client
      .prepare("DELETE FROM __drizzle_migrations WHERE created_at = ?")
      .run(FORK_ONLY_PUBLIC_MIGRATIONS.at(-2)?.createdAt);

    backupBeforeMigrate(db, context, { now }).complete();

    const entries = listDbBackups(dataDir);
    expect(entries.map((entry) => entry.kind)).toEqual(["pinned", "rolling"]);
    expect(entries[0]?.name).toBe(pinnedName);
  });

  it("is decided only by the absence of a bb-pre-vbb file, so a rolling copy does not stop it", () => {
    const dataDir = makeDataDir();
    const db = createForkMigratedDatabase(dataDir);
    const directory = formatDbBackupsDir(dataDir);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "bb-20200101T000000Z-0001_old.db"), "old");

    backupBeforeMigrate(db, context).complete();

    expect(
      listDbBackups(dataDir).filter((entry) => entry.kind === "pinned"),
    ).toHaveLength(1);
  });

  it("checks free space for the pinned copy of a database that already has fork migrations", () => {
    const dataDir = makeDataDir();
    const db = createForkMigratedDatabase(dataDir);

    expect(() =>
      backupBeforeMigrate(db, context, {
        availableBytes: () => 2e9,
        sourceBytes: () => 5e9,
      }),
    ).toThrow(
      `Database backup needs 5.0 GB free in ${formatDbBackupsDir(dataDir)}; 2.0 GB available. Free space, then start vbb again.`,
    );
    expect(backupFiles(dataDir)).toEqual([]);
  });
});

describe("partial backup files", () => {
  it("removes the journal, wal, and shm files that a killed copy leaves with its partial file", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    const directory = formatDbBackupsDir(dataDir);
    mkdirSync(directory, { recursive: true });
    const stem = "bb-pre-vbb-20200101T000000Z.db.partial";
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      writeFileSync(join(directory, `${stem}${suffix}`), "leftover");
    }
    writeFileSync(join(directory, "notes.partial-notes.txt"), "keep");

    backupBeforeMigrate(db, context).complete();

    expect(
      backupFiles(dataDir).filter((name) => name.includes(".partial")),
    ).toEqual(["notes.partial-notes.txt"]);
  });

  it("creates the partial file with mode 0600 before the copy writes to it", () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    const seen: { mode: number; size: number }[] = [];

    backupBeforeMigrate(db, context, {
      vacuumInto: (target, path) => {
        const stats = statSync(path);
        seen.push({ mode: stats.mode & 0o777, size: stats.size });
        target.$client.prepare("VACUUM INTO ?").run(path);
        seen.push({ mode: statSync(path).mode & 0o777, size: 1 });
      },
    }).complete();

    expect(seen).toEqual([
      { mode: 0o600, size: 0 },
      { mode: 0o600, size: 1 },
    ]);
  });

  it("leaves only 0600 partial files when the process is killed during the copy, and the next start removes them", async () => {
    const dataDir = makeDataDir();
    const db = createUpstreamOnlyDatabase(dataDir);
    db.$client.exec("CREATE TABLE big (payload BLOB)");
    db.$client.exec(
      "WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM c WHERE x < 600) INSERT INTO big SELECT zeroblob(1048576) FROM c",
    );
    const rowsBefore = appliedCount(db);
    db.$client.pragma("wal_checkpoint(TRUNCATE)");
    db.$client.close();
    const directory = formatDbBackupsDir(dataDir);
    const child = spawn(
      process.execPath,
      ["--conditions=source", "--import", "tsx", killChildScript, dataDir],
      { cwd: repoRoot, stdio: "ignore" },
    );
    const exited = new Promise<void>((resolveExit) => {
      child.once("exit", () => resolveExit());
    });
    try {
      const deadline = Date.now() + 60_000;
      while (
        !existsSync(directory) ||
        !readdirSync(directory).some((name) =>
          name.endsWith(".partial-journal"),
        )
      ) {
        if (Date.now() > deadline) {
          throw new Error("The backup child never started its copy");
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 5));
      }
    } finally {
      child.kill("SIGKILL");
    }
    await exited;

    const leftovers = readdirSync(directory).sort();
    expect(leftovers).toHaveLength(2);
    expect(leftovers[0]).toMatch(/^bb-pre-vbb-\d{8}T\d{6}Z\.db\.partial$/u);
    expect(leftovers[1]).toBe(`${leftovers[0]}-journal`);
    for (const name of leftovers) {
      expect(statSync(join(directory, name)).mode & 0o777, name).toBe(0o600);
    }
    expect(readDbBackupProgress(dataDir)?.pid).toBe(child.pid);
    const source = open(join(dataDir, "bb.db"));
    expect(appliedCount(source)).toBe(rowsBefore);
    expect(source.$client.pragma("quick_check")).toEqual([
      { quick_check: "ok" },
    ]);

    backupBeforeMigrate(source, context).complete();

    expect(
      backupFiles(dataDir).filter((name) => name.includes(".partial")),
    ).toEqual([]);
    expect(listDbBackups(dataDir)).toHaveLength(1);
    expect(readDbBackupProgress(dataDir)).toBeNull();
  }, 120_000);
});

interface SeededColdThread {
  absolutePath: string;
  digest: string;
  relativePath: string;
  threadId: string;
}

function seedColdThread(
  db: DbConnection,
  dataDir: string,
  tag: string,
): SeededColdThread {
  const threadId = createThread(db, noopNotifier, {
    projectId: PERSONAL_PROJECT_ID,
    providerId: "test-provider",
    status: "idle",
  }).id;
  const plaintext = Buffer.from(`${tag} cold history\n`.repeat(50));
  const digest = createHash("sha256").update(plaintext).digest("hex");
  const relativePath = `cold-history/${threadId}/${digest}-${tag}.jsonl.gz`;
  const absolutePath = join(dataDir, ...relativePath.split("/"));
  mkdirSync(dirname(absolutePath), { mode: 0o700, recursive: true });
  writeFileSync(absolutePath, gzipSync(plaintext), { mode: 0o600 });
  db.insert(coldThreadArchives)
    .values({
      createdAt: 1,
      dataVersion: 1,
      digest,
      firstSequence: 1,
      formatVersion: 2,
      lastSequence: 2,
      relativePath,
      rowCount: 2,
      state: "cold",
      threadId,
      uncompressedBytes: plaintext.length,
      updatedAt: 1,
    })
    .run();
  return { absolutePath, digest, relativePath, threadId };
}

function dropLastForkMigration(db: DbConnection): void {
  db.$client
    .prepare("DELETE FROM __drizzle_migrations WHERE created_at = ?")
    .run(FORK_ONLY_PUBLIC_MIGRATIONS.at(-1)?.createdAt);
}

function restoreLastForkMigration(db: DbConnection): void {
  const entry = FORK_ONLY_PUBLIC_MIGRATIONS.at(-1);
  db.$client
    .prepare(
      "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
    )
    .run(entry?.hash, entry?.createdAt);
}

function createPendingDatabaseWithColdHistory(dataDir: string): {
  cold: SeededColdThread[];
  db: DbConnection;
} {
  const db = open(join(dataDir, "bb.db"));
  migrate(db);
  const cold = [
    seedColdThread(db, dataDir, "a"),
    seedColdThread(db, dataDir, "b"),
  ];
  dropLastForkMigration(db);
  return { cold, db };
}

function bundleFiles(directory: string): string[] {
  const names: string[] = [];
  const walk = (relative: string): void => {
    for (const entry of readdirSync(join(directory, relative), {
      withFileTypes: true,
    })) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else names.push(child);
    }
  };
  walk("");
  return names.sort();
}

describe("backup bundles for databases with cold history", () => {
  it("writes a verified bundle with the database, the cold files and a last-written manifest", () => {
    const dataDir = makeDataDir();
    const { cold, db } = createPendingDatabaseWithColdHistory(dataDir);

    backupBeforeMigrate(db, context).complete();

    const names = backupFiles(dataDir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^bb-pre-vbb-\d{8}T\d{6}Z\.bundle$/u);
    const bundlePath = join(formatDbBackupsDir(dataDir), names[0]!);
    expect(bundleFiles(bundlePath)).toEqual(
      [
        "bb.db",
        "manifest.json",
        ...cold.map((entry) => entry.relativePath),
      ].sort(),
    );
    const manifest = parseDbBackupBundleManifest(
      JSON.parse(readFileSync(join(bundlePath, "manifest.json"), "utf8")),
    );
    expect(manifest.migrationTag).not.toBe("");
    expect(manifest.files.map((file) => file.path).sort()).toEqual(
      ["bb.db", ...cold.map((entry) => entry.relativePath)].sort(),
    );
    for (const file of manifest.files) {
      const bytes = readFileSync(join(bundlePath, ...file.path.split("/")));
      expect(bytes.length, file.path).toBe(file.size);
      expect(createHash("sha256").update(bytes).digest("hex"), file.path).toBe(
        file.sha256,
      );
    }
    for (const entry of cold) {
      expect(
        readFileSync(join(bundlePath, ...entry.relativePath.split("/"))),
      ).toEqual(readFileSync(entry.absolutePath));
    }
    const copy = new Database(join(bundlePath, "bb.db"), { readonly: true });
    try {
      expect(copy.pragma("quick_check")).toEqual([{ quick_check: "ok" }]);
      expect(
        copy
          .prepare(
            "SELECT relative_path FROM cold_thread_archives ORDER BY thread_id",
          )
          .all()
          .map((row) => (row as { relative_path: string }).relative_path)
          .sort(),
      ).toEqual(cold.map((entry) => entry.relativePath).sort());
    } finally {
      copy.close();
    }
    expect(statSync(bundlePath).mode & 0o777).toBe(0o700);
    expect(statSync(join(bundlePath, "manifest.json")).mode & 0o777).toBe(
      0o600,
    );
    expect(
      statSync(join(bundlePath, ...cold[0]!.relativePath.split("/"))).mode &
        0o777,
    ).toBe(0o600);
    expect(listDbBackups(dataDir)).toMatchObject([
      { format: "bundle", kind: "pinned", name: names[0] },
    ]);
    expect(listDbBackups(dataDir)[0]?.sizeBytes).toBeGreaterThan(
      statSync(join(bundlePath, "bb.db")).size,
    );
    expect(readDbBackupProgress(dataDir)).toBeNull();
  });

  it("keeps writing the legacy single file when no thread references a cold file", () => {
    const dataDir = makeDataDir();
    const db = open(join(dataDir, "bb.db"));
    migrate(db);
    const hot = seedColdThread(db, dataDir, "restored");
    db.update(coldThreadArchives)
      .set({ relativePath: null, state: "hot" })
      .run();
    rmSync(hot.absolutePath);
    dropLastForkMigration(db);

    backupBeforeMigrate(db, context).complete();

    const [name] = backupFiles(dataDir);
    expect(name).toMatch(/^bb-pre-vbb-\d{8}T\d{6}Z\.db$/u);
    expect(statSync(join(formatDbBackupsDir(dataDir), name!)).isFile()).toBe(
      true,
    );
    expect(listDbBackups(dataDir)[0]?.format).toBe("legacy");
  });

  function readBundleManifest(dataDir: string) {
    const [name] = backupFiles(dataDir);
    const bundlePath = join(formatDbBackupsDir(dataDir), name!);
    return {
      bundlePath,
      manifest: parseDbBackupBundleManifest(
        JSON.parse(readFileSync(join(bundlePath, "manifest.json"), "utf8")),
      ),
    };
  }

  it("records no gap for a fully intact dataset", () => {
    const dataDir = makeDataDir();
    const { db } = createPendingDatabaseWithColdHistory(dataDir);
    const warnings: string[] = [];

    backupBeforeMigrate(db, context, {
      warn: (message) => warnings.push(message),
    });

    expect(readBundleManifest(dataDir).manifest.missingColdFiles).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it.each([
    [
      "missing",
      "missing",
      (entry: SeededColdThread) => rmSync(entry.absolutePath),
    ],
    [
      "replaced by a directory",
      "not_regular_file",
      (entry: SeededColdThread) => {
        rmSync(entry.absolutePath);
        mkdirSync(entry.absolutePath);
      },
    ],
    [
      "corrupted",
      "digest_mismatch",
      (entry: SeededColdThread) =>
        writeFileSync(entry.absolutePath, gzipSync("something else entirely")),
    ],
    [
      "truncated",
      "digest_mismatch",
      (entry: SeededColdThread) => {
        const bytes = readFileSync(entry.absolutePath);
        writeFileSync(
          entry.absolutePath,
          bytes.subarray(0, Math.floor(bytes.length / 2)),
        );
      },
    ],
  ])(
    "records a cold file that is already %s as a gap, warns, and backs up everything else",
    (_label, reason, damage) => {
      const dataDir = makeDataDir();
      const { cold, db } = createPendingDatabaseWithColdHistory(dataDir);
      damage(cold[1]!);
      const warnings: string[] = [];

      backupBeforeMigrate(db, context, {
        warn: (message) => warnings.push(message),
      }).complete();

      const { bundlePath, manifest } = readBundleManifest(dataDir);
      expect(manifest.missingColdFiles).toEqual([
        {
          path: cold[1]!.relativePath,
          reason,
          threadId: cold[1]!.threadId,
        },
      ]);
      expect(bundleFiles(bundlePath)).toEqual(
        ["bb.db", "manifest.json", cold[0]!.relativePath].sort(),
      );
      expect(manifest.files.map((file) => file.path).sort()).toEqual(
        ["bb.db", cold[0]!.relativePath].sort(),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(cold[1]!.threadId);
      expect(warnings[0]).toContain("cannot be restored from this backup");
      expect(readDbBackupProgress(dataDir)).toBeNull();
    },
  );

  it("records a failed cold row whose file is lost, and a cold row whose file is lost, in one bundle", () => {
    const dataDir = makeDataDir();
    const { cold, db } = createPendingDatabaseWithColdHistory(dataDir);
    db.update(coldThreadArchives)
      .set({ state: "failed" })
      .where(eq(coldThreadArchives.threadId, cold[0]!.threadId))
      .run();
    rmSync(cold[0]!.absolutePath);
    rmSync(cold[1]!.absolutePath);

    backupBeforeMigrate(db, context, { warn: () => undefined }).complete();

    const { manifest } = readBundleManifest(dataDir);
    expect(manifest.files.map((file) => file.path)).toEqual(["bb.db"]);
    expect(manifest.missingColdFiles.map((gap) => gap.threadId).sort()).toEqual(
      cold.map((entry) => entry.threadId).sort(),
    );
  });

  it("still fails the backup when a cold file changes while it is being copied", () => {
    const dataDir = makeDataDir();
    const { cold, db } = createPendingDatabaseWithColdHistory(dataDir);
    const before = appliedCount(db);

    expect(() =>
      backupBeforeMigrate(db, context, {
        afterColdFileRead: (relativePath) => {
          if (relativePath === cold[1]!.relativePath) {
            appendFileSync(cold[1]!.absolutePath, "late append");
          }
        },
      }),
    ).toThrow(/changed while it was being copied/u);

    expect(backupFiles(dataDir)).toEqual([]);
    expect(appliedCount(db)).toBe(before);
    expect(readDbBackupProgress(dataDir)).toBeNull();
  });

  it("fails the backup with a retryable error, and records no gap, when only the copy was damaged and the cold file is intact", () => {
    const dataDir = makeDataDir();
    const { cold, db } = createPendingDatabaseWithColdHistory(dataDir);
    const before = appliedCount(db);

    expect(() =>
      backupBeforeMigrate(db, context, {
        afterColdFileRead: (relativePath) => {
          if (relativePath !== cold[1]!.relativePath) {
            return;
          }
          const directory = formatDbBackupsDir(dataDir);
          const partial = readdirSync(directory).find((name) =>
            name.endsWith(".bundle.partial"),
          );
          writeFileSync(
            join(directory, partial!, ...relativePath.split("/")),
            gzipSync("damaged while copying"),
          );
        },
      }),
    ).toThrow(
      /damaged while it was copied into the backup.*Run the backup again/u,
    );

    expect(backupFiles(dataDir)).toEqual([]);
    expect(appliedCount(db)).toBe(before);
    expect(readFileSync(cold[1]!.absolutePath).length).toBeGreaterThan(0);
  });

  it("fails the backup, and records no gap, when the verifier worker itself stops answering", () => {
    const dataDir = makeDataDir();
    const { db } = createPendingDatabaseWithColdHistory(dataDir);

    expect(() =>
      backupBeforeMigrate(db, context, {
        coldArchiveVerify: { stallMs: 300, workerSource: "process.exit(0)" },
      }),
    ).toThrow(/sent no heartbeat/u);

    expect(backupFiles(dataDir)).toEqual([]);
    expect(readDbBackupProgress(dataDir)).toBeNull();
  });

  it("closes every descriptor when a cold file copy fails", () => {
    const openDescriptors = (): number => readdirSync("/dev/fd").length;
    const dataDir = makeDataDir();
    const { cold, db } = createPendingDatabaseWithColdHistory(dataDir);
    db.$client
      .prepare(
        "UPDATE cold_thread_archives SET relative_path = ? WHERE thread_id = ?",
      )
      .run(cold[0]!.relativePath, cold[1]!.threadId);
    const before = openDescriptors();

    for (let attempt = 0; attempt < 20; attempt += 1) {
      expect(() => backupBeforeMigrate(db, context)).toThrow(
        /EEXIST|file already exists/u,
      );
    }

    expect(openDescriptors()).toBeLessThanOrEqual(before);
    expect(backupFiles(dataDir)).toEqual([]);
  });

  it("restores the rolling bundle of a failed migration, then takes a fresh rolling backup and prunes the restored one on success", async () => {
    const dataDir = makeDataDir();
    const { cold, db } = createPendingDatabaseWithColdHistory(dataDir);
    let clock = Date.parse("2026-03-01T00:00:00Z");
    const now = (): Date => new Date((clock += 60_000));

    backupBeforeMigrate(db, context, { now }).complete();
    backupBeforeMigrate(db, context, { now });
    const failedMigrationBackups = listDbBackups(dataDir);
    const rolling = failedMigrationBackups.find(
      (entry) => entry.kind === "rolling",
    );
    expect(failedMigrationBackups.map((entry) => entry.kind)).toEqual([
      "pinned",
      "rolling",
    ]);
    db.$client.close();
    for (const entry of cold) {
      rmSync(entry.absolutePath);
    }

    const result = await restoreDbBackup(dataDir, rolling?.name ?? "");

    expect(result.coldFileCount).toBe(2);
    for (const entry of cold) {
      expect(readFileSync(entry.absolutePath).length).toBeGreaterThan(0);
    }
    const restored = open(join(dataDir, "bb.db"));
    const handle = backupBeforeMigrate(restored, context, { now });
    const fresh = listDbBackups(dataDir).filter(
      (entry) => entry.kind === "rolling",
    );
    expect(fresh.map((entry) => entry.name)).toContain(rolling?.name);
    expect(fresh).toHaveLength(2);
    handle.complete();

    const finalBackups = listDbBackups(dataDir);
    expect(finalBackups.map((entry) => entry.kind)).toEqual([
      "pinned",
      "rolling",
    ]);
    expect(finalBackups.map((entry) => entry.name)).not.toContain(
      rolling?.name,
    );
    const [freshBundle] = finalBackups.filter(
      (entry) => entry.kind === "rolling",
    );
    const manifest = parseDbBackupBundleManifest(
      JSON.parse(
        readFileSync(join(freshBundle!.path, "manifest.json"), "utf8"),
      ),
    );
    expect(manifest.files.map((file) => file.path).sort()).toEqual(
      ["bb.db", ...cold.map((entry) => entry.relativePath)].sort(),
    );
    expect(manifest.missingColdFiles).toEqual([]);
  });

  it("counts the cold files in the free space check", () => {
    const dataDir = makeDataDir();
    const { cold, db } = createPendingDatabaseWithColdHistory(dataDir);
    const coldBytes = cold.reduce(
      (total, entry) => total + statSync(entry.absolutePath).size,
      0,
    );

    expect(() =>
      backupBeforeMigrate(db, context, {
        availableBytes: () => coldBytes - 1,
        sourceBytes: () => 0,
      }),
    ).toThrow(/Database backup needs/u);
    expect(backupFiles(dataDir)).toEqual([]);

    backupBeforeMigrate(db, context, {
      availableBytes: () => coldBytes,
      sourceBytes: () => 0,
    }).complete();
    expect(backupFiles(dataDir)).toHaveLength(1);
  });

  it("reports progress on the partial directory, which grows as files are copied", () => {
    const dataDir = makeDataDir();
    const { db } = createPendingDatabaseWithColdHistory(dataDir);
    const seen: { partial: boolean; phase: string | undefined }[] = [];

    backupBeforeMigrate(db, context, {
      verifyBackup: () => {
        const progress = readDbBackupProgress(dataDir);
        seen.push({
          partial:
            progress !== null &&
            progress.partialPath.endsWith(".bundle.partial") &&
            statSync(progress.partialPath).isDirectory(),
          phase: progress?.phase,
        });
      },
    }).complete();

    expect(seen).toEqual([{ partial: true, phase: "verifying" }]);
  });

  it("removes an interrupted bundle directory on the next run, and a failed write leaves none", () => {
    const dataDir = makeDataDir();
    const { db } = createPendingDatabaseWithColdHistory(dataDir);
    const directory = formatDbBackupsDir(dataDir);
    mkdirSync(
      join(
        directory,
        "bb-pre-vbb-20200101T000000Z.bundle.partial",
        "cold-history",
      ),
      {
        recursive: true,
      },
    );
    writeFileSync(
      join(directory, "bb-pre-vbb-20200101T000000Z.bundle.partial", "bb.db"),
      "half",
    );

    expect(() =>
      backupBeforeMigrate(db, context, {
        vacuumInto: () => {
          throw new Error("disk went away");
        },
      }),
    ).toThrow(/disk went away/u);
    expect(backupFiles(dataDir)).toEqual([]);

    mkdirSync(join(directory, "bb-pre-vbb-20200101T000000Z.bundle.partial"), {
      recursive: true,
    });
    backupBeforeMigrate(db, context).complete();
    expect(backupFiles(dataDir)).toHaveLength(1);
    expect(backupFiles(dataDir)[0]).toMatch(/\.bundle$/u);
  });

  it("keeps a live backup's partial bundle directory while its progress file names a running process", () => {
    const dataDir = makeDataDir();
    const { db } = createPendingDatabaseWithColdHistory(dataDir);
    const directory = formatDbBackupsDir(dataDir);
    const foreign = join(directory, "bb-pre-vbb-other.bundle.partial");
    mkdirSync(foreign, { recursive: true });
    writeDbBackupProgress(dataDir, {
      partialPath: foreign,
      phase: "copying",
      pid: process.pid,
      targetBytes: 10,
    });

    backupBeforeMigrate(db, context).complete();

    expect(existsSync(foreign)).toBe(true);
  });

  it("reuses the rolling bundle after a failed migration and later prunes older rolling bundles but keeps the pinned one", () => {
    const dataDir = makeDataDir();
    const { db } = createPendingDatabaseWithColdHistory(dataDir);
    let copies = 0;
    const countingVacuum = (target: DbConnection, path: string): void => {
      copies += 1;
      target.$client.prepare("VACUUM INTO ?").run(path);
    };
    let tick = 0;
    const now = (): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++));
    const options = { now, vacuumInto: countingVacuum };
    backupBeforeMigrate(db, context, options).complete();
    const [pinnedName] = backupFiles(dataDir);
    expect(pinnedName).toMatch(/^bb-pre-vbb-.*\.bundle$/u);
    restoreLastForkMigration(db);
    dropLastForkMigration(db);

    backupBeforeMigrate(db, context, options);
    const afterFailure = backupFiles(dataDir);
    const rollingName = afterFailure.find((name) => name.startsWith("bb-2026"));
    expect(rollingName).toMatch(/\.bundle$/u);
    expect(afterFailure).toContain("in-progress.json");
    backupBeforeMigrate(db, context, options);
    expect(copies).toBe(2);
    expect(backupFiles(dataDir)).toEqual(afterFailure);

    const directory = formatDbBackupsDir(dataDir);
    mkdirSync(join(directory, "bb-20200101T000000Z-0001_old.bundle"), {
      recursive: true,
    });
    writeFileSync(
      join(directory, "bb-20200101T000000Z-0001_old.bundle", "bb.db"),
      "old",
    );
    backupBeforeMigrate(db, context, options).complete();

    expect(copies).toBe(2);
    expect(backupFiles(dataDir)).toEqual([pinnedName, rollingName].sort());
    expect(
      listDbBackups(dataDir).map((entry) => [entry.kind, entry.format]),
    ).toEqual([
      ["pinned", "bundle"],
      ["rolling", "bundle"],
    ]);
  });

  it("refuses to take a backup or migrate while a database backup restore is running, and proceeds once it has ended", () => {
    const dataDir = makeDataDir();
    const { db } = createPendingDatabaseWithColdHistory(dataDir);
    writeDbBackupRestoring(dataDir, {
      ...readOwnDbBackupRestoreOwner(),
      installs: [],
      moved: [],
      name: "bb-pre-vbb-20260101T000000Z.bundle",
      phase: "staging",
      rollbackPath: join(dataDir, "db-restore-rollback-x"),
      stagingPath: join(dataDir, "db-restore-staging-x"),
    });
    const before = appliedCount(db);

    expect(() => migrate(db)).toThrow(
      /restore of bb-pre-vbb-20260101T000000Z\.bundle is running/u,
    );
    expect(() => backupBeforeMigrate(db, context)).toThrow(
      /Wait for it to finish/u,
    );

    expect(appliedCount(db)).toBe(before);
    expect(backupFiles(dataDir)).toEqual(["restoring.json"]);
    clearDbBackupRestoring(dataDir);
    backupBeforeMigrate(db, context).complete();
    expect(backupFiles(dataDir)).toHaveLength(1);
  });
});
