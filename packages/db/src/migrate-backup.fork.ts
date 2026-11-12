import Database from "better-sqlite3";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { BRAND_CLI } from "@bb/config/brand";
import {
  BACKUP_SUFFIX,
  PINNED_PREFIX,
  ROLLING_PREFIX,
  formatDbBackupsDir,
  formatUtcStamp,
  listDbBackups,
  type DbBackupEntry,
} from "@bb/config/db-backups";
import {
  clearDbBackupProgress,
  readDbBackupProgress,
  writeDbBackupProgress,
} from "@bb/config/db-backup-progress";
import { isProcessRunning } from "@bb/config/verified-process-stop";
import type { DbConnection } from "./connection.js";
import { isMarkerOnlyPublicMigration } from "./migrate.fork.js";
import {
  readExpectedAppliedMigrations,
  tableExists,
  type ExpectedAppliedMigration,
} from "./migrate.js";

const PARTIAL_SUFFIX = ".partial";
const PARTIAL_FILE_PATTERN = /\.partial(?:-journal|-wal|-shm)?$/u;
const PARTIAL_SIDECAR_SUFFIXES = ["-journal", "-wal", "-shm"] as const;
const IN_PROGRESS_FILE_NAME = "in-progress.json";
const BYTES_PER_GB = 1e9;

export interface MigrationBackupContext {
  forkMigrationsFolder: string;
  migrationsFolder: string;
}

export interface MigrationBackupDeps {
  availableBytes?: (directory: string) => number;
  now?: () => Date;
  sourceBytes?: (databasePath: string) => number;
  vacuumInto?: (db: DbConnection, targetPath: string) => void;
  verifyBackup?: (path: string) => void;
  warn?: (message: string) => void;
}

export interface MigrationBackupHandle {
  complete(): void;
}

const NOOP_HANDLE: MigrationBackupHandle = { complete: () => undefined };

function readInProgressName(directory: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      readFileSync(join(directory, IN_PROGRESS_FILE_NAME), "utf8"),
    );
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const rolling = (parsed as { rolling?: unknown }).rolling;
  return typeof rolling === "string" && rolling.length > 0 ? rolling : null;
}

function writeInProgress(directory: string, rollingName: string): void {
  writeFileSync(
    join(directory, IN_PROGRESS_FILE_NAME),
    `${JSON.stringify({ rolling: rollingName })}\n`,
    { mode: 0o600 },
  );
}

function clearInProgress(directory: string): void {
  rmSync(join(directory, IN_PROGRESS_FILE_NAME), { force: true });
}

function removePartialFiles(dataDir: string, directory: string): void {
  const progress = readDbBackupProgress(dataDir);
  if (progress !== null && isProcessRunning(progress.pid)) {
    return;
  }
  for (const name of readdirSync(directory)) {
    if (PARTIAL_FILE_PATTERN.test(name)) {
      rmSync(join(directory, name), { force: true });
    }
  }
}

interface AppliedRow {
  createdAt: number;
  hash: string;
}

function readAppliedRows(db: DbConnection): AppliedRow[] {
  if (!tableExists(db, "__drizzle_migrations")) {
    return [];
  }
  return db.$client
    .prepare<[], AppliedRow>(
      "SELECT hash, created_at AS createdAt FROM __drizzle_migrations WHERE created_at IS NOT NULL",
    )
    .all();
}

function hasPendingForkTrack(
  forkJournal: ExpectedAppliedMigration[],
  applied: AppliedRow[],
): boolean {
  return forkJournal.some((migration) =>
    applied.some(
      (row) =>
        row.hash === migration.hash && row.createdAt === migration.createdAt,
    ),
  );
}

interface PendingAnalysis {
  lastAppliedTag: string;
  pending: boolean;
}

function analyzePendingMigrations(
  db: DbConnection,
  context: MigrationBackupContext,
): PendingAnalysis {
  const applied = readAppliedRows(db);
  if (applied.length === 0) {
    return { lastAppliedTag: "none", pending: false };
  }
  const journal = readExpectedAppliedMigrations(context.migrationsFolder);
  const forkJournal = readExpectedAppliedMigrations(
    context.forkMigrationsFolder,
  );
  const appliedCreatedAts = new Set(applied.map((row) => row.createdAt));
  const publicPending = journal.some(
    (migration) =>
      !appliedCreatedAts.has(migration.createdAt) &&
      !isMarkerOnlyPublicMigration(db, migration),
  );
  const pending = publicPending || hasPendingForkTrack(forkJournal, applied);
  const lastApplied = journal
    .filter((migration) => appliedCreatedAts.has(migration.createdAt))
    .at(-1);
  return {
    lastAppliedTag: lastApplied?.tag ?? "unknown",
    pending,
  };
}

function defaultVacuumInto(db: DbConnection, targetPath: string): void {
  db.$client.prepare("VACUUM INTO ?").run(targetPath);
}

function verifyBackupFile(path: string): void {
  const copy = new Database(path, { readonly: true });
  try {
    const rows = copy.pragma("quick_check") as { quick_check: string }[];
    if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
      throw new Error(
        `quick_check reported ${JSON.stringify(rows.slice(0, 3))}`,
      );
    }
  } finally {
    copy.close();
  }
}

function fsyncFile(path: string): void {
  const descriptor = openSync(path, "r+");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function formatGigabytes(bytes: number): string {
  return (bytes / BYTES_PER_GB).toFixed(1);
}

function databaseBytes(path: string): number {
  let total = statSync(path).size;
  for (const suffix of ["-wal"]) {
    try {
      total += statSync(`${path}${suffix}`).size;
    } catch {}
  }
  return total;
}

class DbBackupSpaceError extends Error {}

function volumeAvailableBytes(directory: string): number {
  const stats = statfsSync(directory);
  return stats.bavail * stats.bsize;
}

function assertFreeSpace(
  directory: string,
  neededBytes: number,
  availableBytesOf: (directory: string) => number,
): void {
  const availableBytes = availableBytesOf(directory);
  if (availableBytes < neededBytes) {
    throw new DbBackupSpaceError(
      `Database backup needs ${formatGigabytes(neededBytes)} GB free in ${directory}; ${formatGigabytes(availableBytes)} GB available. Free space, then start ${BRAND_CLI} again.`,
    );
  }
}

function writeBackup(args: {
  dataDir: string;
  db: DbConnection;
  directory: string;
  finalPath: string;
  sourceBytes: number;
  vacuumInto: (db: DbConnection, targetPath: string) => void;
  verifyBackup: (path: string) => void;
}): void {
  const partialPath = `${args.finalPath}${PARTIAL_SUFFIX}`;
  const partialPaths = [
    partialPath,
    ...PARTIAL_SIDECAR_SUFFIXES.map((suffix) => `${partialPath}${suffix}`),
  ];
  const progress = {
    partialPath,
    pid: process.pid,
    targetBytes: args.sourceBytes,
  };
  writeDbBackupProgress(args.dataDir, { ...progress, phase: "copying" });
  try {
    closeSync(openSync(partialPath, "wx", 0o600));
    args.vacuumInto(args.db, partialPath);
    writeDbBackupProgress(args.dataDir, { ...progress, phase: "verifying" });
    args.verifyBackup(partialPath);
    fsyncFile(partialPath);
    renameSync(partialPath, args.finalPath);
  } catch (error) {
    for (const path of partialPaths) {
      rmSync(path, { force: true });
    }
    throw error;
  } finally {
    clearDbBackupProgress(args.dataDir);
  }
}

export function backupBeforeMigrate(
  db: DbConnection,
  context: MigrationBackupContext,
  deps: MigrationBackupDeps = {},
): MigrationBackupHandle {
  const databasePath = db.$client.name;
  if (
    databasePath === ":memory:" ||
    databasePath === "" ||
    !existsSync(databasePath)
  ) {
    return NOOP_HANDLE;
  }
  const dataDir = dirname(databasePath);
  const directory = formatDbBackupsDir(dataDir);
  const analysis = analyzePendingMigrations(db, context);
  if (!analysis.pending) {
    clearInProgress(directory);
    return NOOP_HANDLE;
  }
  try {
    mkdirSync(directory, { mode: 0o700, recursive: true });
    chmodSync(directory, 0o700);
    removePartialFiles(dataDir, directory);
    const existing = listDbBackups(dataDir);
    const hasPinned = existing.some((entry) => entry.kind === "pinned");
    const now = deps.now ?? (() => new Date());
    const vacuumInto = deps.vacuumInto ?? defaultVacuumInto;
    const verifyBackup = deps.verifyBackup ?? verifyBackupFile;
    const sourceBytesOf = deps.sourceBytes ?? databaseBytes;
    const availableBytesOf = deps.availableBytes ?? volumeAvailableBytes;
    const inProgressName = readInProgressName(directory);
    let kept: DbBackupEntry | null =
      existing.find((entry) => entry.name === inProgressName) ?? null;
    if (kept === null) {
      const takePinned = !hasPinned;
      const kind = takePinned ? "pinned" : "rolling";
      const name = takePinned
        ? `${PINNED_PREFIX}${formatUtcStamp(now())}${BACKUP_SUFFIX}`
        : `${ROLLING_PREFIX}${formatUtcStamp(now())}-${analysis.lastAppliedTag}${BACKUP_SUFFIX}`;
      const sourceBytes = sourceBytesOf(databasePath);
      assertFreeSpace(directory, sourceBytes, availableBytesOf);
      const finalPath = join(directory, name);
      writeBackup({
        dataDir,
        db,
        directory,
        finalPath,
        sourceBytes,
        vacuumInto,
        verifyBackup,
      });
      kept = {
        createdAt: now(),
        kind,
        name,
        path: finalPath,
        sizeBytes: statSync(finalPath).size,
      };
    }
    const keptEntry: DbBackupEntry = kept;
    writeInProgress(directory, keptEntry.name);
    const warn =
      deps.warn ?? ((message: string) => process.stderr.write(`${message}\n`));
    return {
      complete() {
        try {
          clearInProgress(directory);
          for (const entry of listDbBackups(dataDir)) {
            if (entry.kind === "rolling" && entry.path !== keptEntry.path) {
              rmSync(entry.path, { force: true });
            }
          }
        } catch (error) {
          warn(
            `Could not clean up database backups in ${directory}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    };
  } catch (error) {
    if (error instanceof DbBackupSpaceError) {
      throw error;
    }
    throw new Error(
      `Database backup failed in ${directory}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
