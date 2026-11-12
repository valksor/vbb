import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  statfsSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { BRAND_CLI } from "@bb/config/brand";
import {
  DB_BACKUP_BUNDLE_COLD_HISTORY_DIR,
  DB_BACKUP_BUNDLE_DATABASE_PATH,
  DB_BACKUP_BUNDLE_FORMAT,
  DB_BACKUP_BUNDLE_MANIFEST_NAME,
  DB_BACKUP_BUNDLE_VERSION,
  isDbBackupBundleFilePath,
  parseDbBackupBundleManifest,
  type DbBackupBundleFile,
  type DbBackupColdFileGapReason,
  type DbBackupMissingColdFile,
} from "@bb/config/db-backup-bundle";
import {
  BACKUP_SUFFIX,
  BUNDLE_SUFFIX,
  PINNED_PREFIX,
  ROLLING_PREFIX,
  clearDbBackupInProgress,
  describeDbRestoreBlockingStart,
  formatDbBackupsDir,
  formatUtcStamp,
  listDbBackupNamesInUse,
  listDbBackups,
  measureDbBackupBytes,
  readDbBackupInProgressName,
  removeDbBackup,
  writeDbBackupInProgress,
  type DbBackupEntry,
} from "@bb/config/db-backups";
import {
  clearDbBackupProgress,
  readDbBackupProgress,
  writeDbBackupProgress,
} from "@bb/config/db-backup-progress";
import { isProcessRunning } from "@bb/config/verified-process-stop";
import {
  readColdArchiveReferences,
  type ColdArchiveReference,
} from "./cold-archive-references.fork.js";
import {
  ColdArchiveVerifierError,
  verifyColdArchiveDigestSync,
  type ColdArchiveVerifyOptions,
} from "./cold-archive-verify.fork.js";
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
const BYTES_PER_GB = 1e9;
const COPY_CHUNK_BYTES = 1024 * 1024;

export interface MigrationBackupContext {
  forkMigrationsFolder: string;
  migrationsFolder: string;
}

export interface MigrationBackupDeps {
  afterColdFileRead?: (relativePath: string) => void;
  coldArchiveVerify?: ColdArchiveVerifyOptions;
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

function removePartialFiles(dataDir: string, directory: string): void {
  const progress = readDbBackupProgress(dataDir);
  if (progress !== null && isProcessRunning(progress.pid)) {
    return;
  }
  for (const name of readdirSync(directory)) {
    if (PARTIAL_FILE_PATTERN.test(name)) {
      rmSync(join(directory, name), { force: true, recursive: true });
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
    .sort((left, right) => left.createdAt - right.createdAt)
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

function fsyncDirectory(path: string): void {
  let descriptor: number;
  try {
    descriptor = openSync(path, "r");
  } catch (error) {
    if (process.platform === "win32") {
      return;
    }
    throw error;
  }
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function writeFully(descriptor: number, buffer: Buffer, length: number): void {
  let written = 0;
  while (written < length) {
    written += writeSync(descriptor, buffer, written, length - written);
  }
}

function hashFile(path: string): { sha256: string; size: number } {
  const hash = createHash("sha256");
  const descriptor = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  let size = 0;
  try {
    for (;;) {
      const read = readSync(descriptor, buffer, 0, buffer.length, null);
      if (read === 0) {
        break;
      }
      hash.update(buffer.subarray(0, read));
      size += read;
    }
  } finally {
    closeSync(descriptor);
  }
  return { sha256: hash.digest("hex"), size };
}

function coldFileFailure(
  reference: ColdArchiveReference,
  reason: string,
): Error {
  return new Error(
    `Cold history file ${reference.relativePath} for thread ${reference.threadId} ${reason}`,
  );
}

type ColdSource =
  | { kind: "file"; source: string }
  | { kind: "gap"; reason: DbBackupColdFileGapReason };

function resolveColdSource(
  dataDir: string,
  reference: ColdArchiveReference,
): ColdSource {
  const relativePath = reference.relativePath;
  if (
    relativePath === DB_BACKUP_BUNDLE_DATABASE_PATH ||
    !isDbBackupBundleFilePath(relativePath)
  ) {
    throw coldFileFailure(reference, "is not a cold-history path");
  }
  const source = join(dataDir, ...relativePath.split("/"));
  let stats;
  try {
    stats = lstatSync(source);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return { kind: "gap", reason: "missing" };
    }
    throw error;
  }
  if (!stats.isFile()) {
    return { kind: "gap", reason: "not_regular_file" };
  }
  const root = realpathSync(join(dataDir, DB_BACKUP_BUNDLE_COLD_HISTORY_DIR));
  const parent = realpathSync(dirname(source));
  if (parent !== root && !parent.startsWith(`${root}${sep}`)) {
    throw coldFileFailure(reference, "is outside the cold-history directory");
  }
  return { kind: "file", source };
}

function readColdReferencesFromFile(path: string): ColdArchiveReference[] {
  const copy = new Database(path, { readonly: true });
  try {
    return readColdArchiveReferences(copy);
  } finally {
    copy.close();
  }
}

function coldFilesBytes(
  dataDir: string,
  references: ColdArchiveReference[],
): number {
  let total = 0;
  for (const reference of references) {
    const source = resolveColdSource(dataDir, reference);
    if (source.kind === "file") {
      total += statSync(source.source).size;
    }
  }
  return total;
}

function closeDescriptors(...descriptors: (number | undefined)[]): void {
  const failures: unknown[] = [];
  for (const descriptor of descriptors) {
    if (descriptor === undefined) {
      continue;
    }
    try {
      closeSync(descriptor);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw failures[0];
  }
}

type ColdCopyOutcome =
  | { file: DbBackupBundleFile; kind: "copied" }
  | { kind: "gap"; reason: DbBackupColdFileGapReason };

function copyColdFile(
  dataDir: string,
  bundleDirectory: string,
  reference: ColdArchiveReference,
  directories: Set<string>,
  afterColdFileRead: ((relativePath: string) => void) | undefined,
): ColdCopyOutcome {
  const resolved = resolveColdSource(dataDir, reference);
  if (resolved.kind === "gap") {
    return resolved;
  }
  const source = resolved.source;
  const destination = join(
    bundleDirectory,
    ...reference.relativePath.split("/"),
  );
  const sourceSize = statSync(source).size;
  const root = join(bundleDirectory, DB_BACKUP_BUNDLE_COLD_HISTORY_DIR);
  mkdirSync(dirname(destination), { mode: 0o700, recursive: true });
  directories.add(root);
  directories.add(dirname(destination));
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  let size = 0;
  let input: number | undefined;
  let output: number | undefined;
  try {
    input = openSync(source, "r");
    output = openSync(destination, "wx", 0o600);
    for (;;) {
      const read = readSync(input, buffer, 0, buffer.length, null);
      if (read === 0) {
        break;
      }
      hash.update(buffer.subarray(0, read));
      writeFully(output, buffer, read);
      size += read;
    }
    fsyncSync(output);
  } finally {
    closeDescriptors(input, output);
  }
  afterColdFileRead?.(reference.relativePath);
  if (size !== sourceSize || statSync(source).size !== sourceSize) {
    throw coldFileFailure(reference, "changed while it was being copied");
  }
  return {
    file: {
      path: reference.relativePath,
      sha256: hash.digest("hex"),
      size,
    },
    kind: "copied",
  };
}

function verifyColdFileAt(
  path: string,
  reference: ColdArchiveReference,
  options: ColdArchiveVerifyOptions | undefined,
): boolean {
  try {
    verifyColdArchiveDigestSync(path, reference, options);
    return true;
  } catch (error) {
    if (error instanceof ColdArchiveVerifierError) {
      throw coldFileFailure(reference, error.message);
    }
    return false;
  }
}

function isColdSourceIntact(
  dataDir: string,
  reference: ColdArchiveReference,
  options: ColdArchiveVerifyOptions | undefined,
): boolean {
  const source = resolveColdSource(dataDir, reference);
  return (
    source.kind === "file" &&
    verifyColdFileAt(source.source, reference, options)
  );
}

function discardCopiedColdFile(
  bundleDirectory: string,
  reference: ColdArchiveReference,
  directories: Set<string>,
): void {
  const path = join(bundleDirectory, ...reference.relativePath.split("/"));
  rmSync(path, { force: true });
  const parent = dirname(path);
  if (readdirSync(parent).length === 0) {
    rmdirSync(parent);
    directories.delete(parent);
  }
}

const GAP_REASON_TEXT: Record<DbBackupColdFileGapReason, string> = {
  digest_mismatch: "does not match its recorded digest",
  missing: "is missing",
  not_regular_file: "is not a regular file",
};

function describeColdFileGap(gap: DbBackupMissingColdFile): string {
  return `Cold history for thread ${gap.threadId} (${gap.path}) ${GAP_REASON_TEXT[gap.reason]}. This backup does not contain it, so that thread's history cannot be restored from this backup.`;
}

function writeBundle(args: {
  afterColdFileRead: ((relativePath: string) => void) | undefined;
  coldArchiveVerify: ColdArchiveVerifyOptions | undefined;
  dataDir: string;
  db: DbConnection;
  finalPath: string;
  migrationTag: string;
  now: () => Date;
  sourceBytes: number;
  vacuumInto: (db: DbConnection, targetPath: string) => void;
  verifyBackup: (path: string) => void;
  warn: (message: string) => void;
}): void {
  const partialPath = `${args.finalPath}${PARTIAL_SUFFIX}`;
  const databasePath = join(partialPath, DB_BACKUP_BUNDLE_DATABASE_PATH);
  const progress = {
    partialPath,
    pid: process.pid,
    targetBytes: args.sourceBytes,
  };
  writeDbBackupProgress(args.dataDir, { ...progress, phase: "copying" });
  try {
    mkdirSync(partialPath, { mode: 0o700 });
    closeSync(openSync(databasePath, "wx", 0o600));
    args.vacuumInto(args.db, databasePath);
    const references = readColdReferencesFromFile(databasePath);
    const directories = new Set<string>();
    const coldFiles: DbBackupBundleFile[] = [];
    const missingColdFiles: DbBackupMissingColdFile[] = [];
    const gapOf = (
      reference: ColdArchiveReference,
      reason: DbBackupColdFileGapReason,
    ): DbBackupMissingColdFile => ({
      path: reference.relativePath,
      reason,
      threadId: reference.threadId,
    });
    const copiedReferences: ColdArchiveReference[] = [];
    for (const reference of references) {
      const outcome = copyColdFile(
        args.dataDir,
        partialPath,
        reference,
        directories,
        args.afterColdFileRead,
      );
      if (outcome.kind === "gap") {
        missingColdFiles.push(gapOf(reference, outcome.reason));
        continue;
      }
      coldFiles.push(outcome.file);
      copiedReferences.push(reference);
    }
    writeDbBackupProgress(args.dataDir, { ...progress, phase: "verifying" });
    args.verifyBackup(databasePath);
    for (const suffix of PARTIAL_SIDECAR_SUFFIXES) {
      rmSync(`${databasePath}${suffix}`, { force: true });
    }
    fsyncFile(databasePath);
    for (const reference of copiedReferences) {
      if (
        !verifyColdFileAt(
          join(partialPath, ...reference.relativePath.split("/")),
          reference,
          args.coldArchiveVerify,
        )
      ) {
        if (
          isColdSourceIntact(args.dataDir, reference, args.coldArchiveVerify)
        ) {
          throw coldFileFailure(
            reference,
            "was damaged while it was copied into the backup, but the file in the data directory is intact. Run the backup again",
          );
        }
        discardCopiedColdFile(partialPath, reference, directories);
        coldFiles.splice(
          coldFiles.findIndex((file) => file.path === reference.relativePath),
          1,
        );
        missingColdFiles.push(gapOf(reference, "digest_mismatch"));
      }
    }
    const manifest = parseDbBackupBundleManifest({
      createdAt: args.now().toISOString(),
      files: [
        { path: DB_BACKUP_BUNDLE_DATABASE_PATH, ...hashFile(databasePath) },
        ...coldFiles,
      ],
      format: DB_BACKUP_BUNDLE_FORMAT,
      migrationTag: args.migrationTag,
      missingColdFiles,
      version: DB_BACKUP_BUNDLE_VERSION,
    });
    const manifestPath = join(partialPath, DB_BACKUP_BUNDLE_MANIFEST_NAME);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    fsyncFile(manifestPath);
    for (const directory of directories) {
      fsyncDirectory(directory);
    }
    fsyncDirectory(partialPath);
    renameSync(partialPath, args.finalPath);
    fsyncDirectory(dirname(args.finalPath));
    for (const gap of manifest.missingColdFiles) {
      args.warn(describeColdFileGap(gap));
    }
  } catch (error) {
    rmSync(partialPath, { force: true, recursive: true });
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
  const liveRestore = describeDbRestoreBlockingStart(dataDir);
  if (liveRestore !== null) {
    throw new Error(liveRestore);
  }
  const directory = formatDbBackupsDir(dataDir);
  const analysis = analyzePendingMigrations(db, context);
  if (!analysis.pending) {
    clearDbBackupInProgress(directory);
    return NOOP_HANDLE;
  }
  try {
    mkdirSync(directory, { mode: 0o700, recursive: true });
    chmodSync(directory, 0o700);
    removePartialFiles(dataDir, directory);
    const existing = listDbBackups(dataDir);
    const hasPinned = existing.some((entry) => entry.kind === "pinned");
    const warn =
      deps.warn ?? ((message: string) => process.stderr.write(`${message}\n`));
    const now = deps.now ?? (() => new Date());
    const vacuumInto = deps.vacuumInto ?? defaultVacuumInto;
    const verifyBackup = deps.verifyBackup ?? verifyBackupFile;
    const sourceBytesOf = deps.sourceBytes ?? databaseBytes;
    const availableBytesOf = deps.availableBytes ?? volumeAvailableBytes;
    const inProgressName = readDbBackupInProgressName(directory);
    let kept: DbBackupEntry | null =
      existing.find((entry) => entry.name === inProgressName) ?? null;
    if (kept === null) {
      const takePinned = !hasPinned;
      const kind = takePinned ? "pinned" : "rolling";
      const coldReferences = readColdArchiveReferences(db.$client);
      const format = coldReferences.length > 0 ? "bundle" : "legacy";
      const suffix = format === "bundle" ? BUNDLE_SUFFIX : BACKUP_SUFFIX;
      const name = takePinned
        ? `${PINNED_PREFIX}${formatUtcStamp(now())}${suffix}`
        : `${ROLLING_PREFIX}${formatUtcStamp(now())}-${analysis.lastAppliedTag}${suffix}`;
      const sourceBytes =
        sourceBytesOf(databasePath) + coldFilesBytes(dataDir, coldReferences);
      assertFreeSpace(directory, sourceBytes, availableBytesOf);
      const finalPath = join(directory, name);
      if (format === "bundle") {
        writeBundle({
          afterColdFileRead: deps.afterColdFileRead,
          coldArchiveVerify: deps.coldArchiveVerify,
          dataDir,
          db,
          finalPath,
          migrationTag: analysis.lastAppliedTag,
          now,
          sourceBytes,
          vacuumInto,
          verifyBackup,
          warn,
        });
      } else {
        writeBackup({
          dataDir,
          db,
          directory,
          finalPath,
          sourceBytes,
          vacuumInto,
          verifyBackup,
        });
      }
      kept = {
        createdAt: now(),
        format,
        kind,
        name,
        path: finalPath,
        sizeBytes: measureDbBackupBytes(finalPath),
      };
    }
    const keptEntry: DbBackupEntry = kept;
    writeDbBackupInProgress(directory, keptEntry.name);
    return {
      complete() {
        try {
          clearDbBackupInProgress(directory);
          const inUse = listDbBackupNamesInUse(dataDir);
          for (const entry of listDbBackups(dataDir)) {
            if (
              entry.kind === "rolling" &&
              entry.path !== keptEntry.path &&
              !inUse.has(entry.name)
            ) {
              removeDbBackup(entry);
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
