import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { formatDbBackupsDir, listDbBackups } from "@bb/config/db-backups";
import { createConnection, migrate, type DbConnection } from "../src/index.js";
import { FORK_ONLY_PUBLIC_MIGRATIONS } from "../src/migrate.fork.js";
import { createForkHistory } from "./fixtures/fork-history.fork.js";

const bbLocalPublicCount = 148;
const quiesceHash =
  "f162a056f845a9e712b63f50351f0651858c5659c6c2fc05cd063f49c15ca87f";
const worktreePromotionHash =
  "dbdda013c3b84e828babc97fcebe1761bea42507c6cf8dabcb6dc8b4b392f07d";
const legacyQuiesceWhen = 1_789_631_822_477;
const legacyPromotionWhen = 1_789_631_836_275;

const quiesceMigrationWhen = FORK_ONLY_PUBLIC_MIGRATIONS.find(
  (entry) => entry.tag === "0158_sudden_goliath",
)?.createdAt;

const tempDirs: string[] = [];
const openConnections: DbConnection[] = [];

interface LedgerRow {
  createdAt: number;
  hash: string;
  id: number | null;
}

interface DbState {
  fork: LedgerRow[];
  public: LedgerRow[];
  schema: unknown[];
}

function makeDataDir(): string {
  const root = mkdtempSync(join(tmpdir(), "vbb-repeat-start-"));
  tempDirs.push(root);
  return root;
}

function open(dataDir: string): DbConnection {
  const db = createConnection(join(dataDir, "bb.db"));
  openConnections.push(db);
  return db;
}

function reopen(dataDir: string, db: DbConnection): DbConnection {
  db.$client.close();
  return open(dataDir);
}

function ledgerRows(db: DbConnection, table: string): LedgerRow[] {
  return db.$client
    .prepare<[], LedgerRow>(
      `SELECT id, hash, created_at AS createdAt FROM ${table} ORDER BY created_at, rowid`,
    )
    .all();
}

function stateOf(db: DbConnection): DbState {
  return {
    fork: ledgerRows(db, "__bb_fork_migrations"),
    public: ledgerRows(db, "__drizzle_migrations"),
    schema: db.$client
      .prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")
      .all(),
  };
}

function backupNames(dataDir: string): string[] {
  try {
    return readdirSync(formatDbBackupsDir(dataDir)).sort();
  } catch {
    return [];
  }
}

function simulateBbLocalMigrator(db: DbConnection): void {
  const ledgerLength = ledgerRows(db, "__bb_fork_migrations").length;
  for (const [expectedIndex, hash] of [
    quiesceHash,
    worktreePromotionHash,
  ].entries()) {
    const found = db.$client
      .prepare(
        "SELECT 1 AS found FROM __drizzle_migrations WHERE hash = ? AND created_at IS NOT NULL LIMIT 1",
      )
      .get(hash);
    if (found === undefined) continue;
    if (ledgerLength <= expectedIndex) {
      throw new Error(
        "The simulation covers databases whose private ledger already holds the legacy migration",
      );
    }
    db.$client
      .prepare("DELETE FROM __drizzle_migrations WHERE hash = ?")
      .run(hash);
  }
}

function runStarts(
  dataDir: string,
  db: DbConnection,
  starts: number,
  expected: DbState,
  expectedBackups: string[],
): DbConnection {
  let current = db;
  for (let start = 0; start < starts; start += 1) {
    current = reopen(dataDir, current);
    migrate(current);
    expect(stateOf(current), `start ${start + 1}`).toEqual(expected);
    expect(backupNames(dataDir), `start ${start + 1}`).toEqual(expectedBackups);
  }
  return current;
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

describe("repeated vbb starts on a database shared with bb Local", () => {
  it("migrates a bb Local database with one backup, then stays stable through bb Local starts", () => {
    const dataDir = makeDataDir();
    let db = open(dataDir);
    createForkHistory(db, 5, bbLocalPublicCount);
    const before = stateOf(db);
    expect(before.public).toHaveLength(bbLocalPublicCount);
    expect(before.fork).toHaveLength(5);
    db = reopen(dataDir, db);

    migrate(db);

    const settled = stateOf(db);
    expect(settled.public.length).toBeGreaterThan(bbLocalPublicCount);
    expect(settled.fork).toEqual(before.fork);
    const backups = backupNames(dataDir);
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/^bb-pre-vbb-\d{8}T\d{6}Z\.db$/u);
    db = runStarts(dataDir, db, 3, settled, backups);

    for (let cycle = 1; cycle <= 3; cycle += 1) {
      simulateBbLocalMigrator(db);
      const afterBbLocal = stateOf(db);
      expect(afterBbLocal.public, `bb Local start ${cycle}`).toHaveLength(
        settled.public.length - 1,
      );
      expect(afterBbLocal.public.map((row) => row.createdAt)).not.toContain(
        quiesceMigrationWhen,
      );
      db = runStarts(dataDir, db, 3, settled, backups);
    }

    const pinned = listDbBackups(dataDir)[0];
    const copy = new Database(pinned?.path ?? "", { readonly: true });
    try {
      expect(
        copy
          .prepare<[], { created_at: number; hash: string }>(
            "SELECT hash, created_at FROM __drizzle_migrations ORDER BY rowid",
          )
          .all(),
      ).toEqual(
        before.public.map((row) => ({
          created_at: row.createdAt,
          hash: row.hash,
        })),
      );
      expect(
        copy
          .prepare("SELECT COUNT(*) AS total FROM __bb_fork_migrations")
          .get(),
      ).toEqual({ total: 5 });
    } finally {
      copy.close();
    }
  });

  it("starts from a database at 0157 without a backup and keeps it stable", () => {
    const dataDir = makeDataDir();
    let db = open(dataDir);
    createForkHistory(db, 5, bbLocalPublicCount);
    migrate(db);
    const settled = stateOf(db);
    simulateBbLocalMigrator(db);
    rmSync(formatDbBackupsDir(dataDir), { force: true, recursive: true });
    expect(stateOf(db).public).toHaveLength(settled.public.length - 1);
    expect(stateOf(db).public.map((row) => row.createdAt)).not.toContain(
      quiesceMigrationWhen,
    );

    runStarts(dataDir, db, 3, settled, []);
  });

  it("takes no backup and rewrites no row once a legacy private history is adopted", () => {
    const dataDir = makeDataDir();
    let db = open(dataDir);
    createForkHistory(db, 2, 117);
    db.$client.exec("DELETE FROM __bb_fork_migrations");
    const insertLegacy = db.$client.prepare(
      "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
    );
    insertLegacy.run(quiesceHash, legacyQuiesceWhen);
    insertLegacy.run(worktreePromotionHash, legacyPromotionWhen);
    db = reopen(dataDir, db);

    migrate(db);

    const settled = stateOf(db);
    expect(
      settled.public.filter((row) => row.createdAt === legacyQuiesceWhen),
    ).toEqual([]);
    expect(settled.fork.map((row) => row.hash)).toContain(quiesceHash);
    const backups = backupNames(dataDir);
    expect(backups).toHaveLength(1);
    runStarts(dataDir, db, 3, settled, backups);
  });

  it("still takes a backup when the work-quiesce migration has never been applied", () => {
    const dataDir = makeDataDir();
    let db = open(dataDir);
    createForkHistory(db, 0, bbLocalPublicCount);
    db = reopen(dataDir, db);

    migrate(db);

    expect(backupNames(dataDir)).toHaveLength(1);
    expect(ledgerRows(db, "__drizzle_migrations").length).toBeGreaterThan(
      bbLocalPublicCount,
    );
  });
});
