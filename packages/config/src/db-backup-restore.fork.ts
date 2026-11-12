import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { BRAND_CLI } from "./brand.fork.js";
import {
  DB_BACKUP_BUNDLE_COLD_HISTORY_DIR,
  DB_BACKUP_BUNDLE_DATABASE_PATH,
  DB_BACKUP_BUNDLE_MANIFEST_NAME,
  parseDbBackupBundleManifest,
  type DbBackupBundleFile,
  type DbBackupMissingColdFile,
} from "./db-backup-bundle.fork.js";
import {
  clearDbBackupInProgress,
  classifyDbBackupRestoring,
  clearDbBackupRestoring,
  createDbBackupRestoring,
  describeLiveDbBackupRestoring,
  describeUnknownDbBackupRestoring,
  formatDbBackupsDir,
  formatDbRestoreManualRecovery,
  formatDbRestoreRecoverCommand,
  formatUtcStamp,
  isDbBackupRestoringExistsError,
  listDbBackups,
  readDbBackupRestoring,
  readOwnDbBackupRestoreOwner,
  RESTORE_RECORD_FILE_NAME,
  RESTORE_ROLLBACK_PREFIX,
  RESTORE_STAGING_PREFIX,
  writeDbBackupRestoring,
  type DbBackupEntry,
  type DbBackupFormat,
  type DbBackupRestoringMarker,
} from "./db-backups.fork.js";
import { assertNoRunningBb } from "./running-bb-guard.fork.js";

const DATABASE_FILE_NAME = "bb.db";
const DATABASE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
const COPY_CHUNK_BYTES = 1024 * 1024;

export interface RestoreDbBackupHooks {
  afterInstall?: () => Promise<void> | void;
  afterMoveAside?: () => Promise<void> | void;
  afterMoveAsideEntry?: (name: string) => Promise<void> | void;
  afterStage?: () => Promise<void> | void;
  availableBytes?: (directory: string) => Promise<number> | number;
  beforeMarker?: () => Promise<void> | void;
}

export interface RestoreDbBackupResult {
  coldFileCount: number;
  format: DbBackupFormat;
  missingColdFiles: DbBackupMissingColdFile[];
  name: string;
  rollbackPath: string | null;
}

interface PlannedFile {
  path: string;
  sha256: string | null;
  size: number | null;
  source: string;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

interface RestorePlan {
  files: PlannedFile[];
  missingColdFiles: DbBackupMissingColdFile[];
}

async function assertPlainBackupFile(
  entry: DbBackupEntry,
  relativePath: string,
): Promise<void> {
  const segments = relativePath.split("/");
  let current = entry.path;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    const stats = await lstat(current).catch((error: unknown) => {
      if (hasErrorCode(error, "ENOENT")) {
        throw new Error(`Backup file ${relativePath} is missing.`);
      }
      throw error;
    });
    const last = index === segments.length - 1;
    if (last ? !stats.isFile() : !stats.isDirectory()) {
      throw new Error(
        `Backup file ${relativePath} is not a regular file inside ${entry.name}; backups may not contain symbolic links or special files.`,
      );
    }
  }
}

async function readBundlePlan(entry: DbBackupEntry): Promise<RestorePlan> {
  let manifestText: string;
  try {
    await assertPlainBackupFile(entry, DB_BACKUP_BUNDLE_MANIFEST_NAME);
    manifestText = await readFile(
      join(entry.path, DB_BACKUP_BUNDLE_MANIFEST_NAME),
      "utf8",
    );
  } catch (error) {
    throw new Error(
      `Backup ${entry.name} has no readable ${DB_BACKUP_BUNDLE_MANIFEST_NAME}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(manifestText);
  } catch {
    throw new Error(
      `Backup ${entry.name} has an unreadable ${DB_BACKUP_BUNDLE_MANIFEST_NAME}.`,
    );
  }
  const manifest = parseDbBackupBundleManifest(manifestJson);
  for (const file of manifest.files) {
    await assertPlainBackupFile(entry, file.path);
  }
  return {
    files: manifest.files.map((file: DbBackupBundleFile) => ({
      path: file.path,
      sha256: file.sha256,
      size: file.size,
      source: join(entry.path, ...file.path.split("/")),
    })),
    missingColdFiles: manifest.missingColdFiles,
  };
}

function readLegacyPlan(entry: DbBackupEntry): RestorePlan {
  return {
    files: [
      {
        path: DB_BACKUP_BUNDLE_DATABASE_PATH,
        sha256: null,
        size: null,
        source: entry.path,
      },
    ],
    missingColdFiles: [],
  };
}

async function copyVerified(
  file: PlannedFile,
  destination: string,
): Promise<void> {
  await mkdir(dirname(destination), { mode: 0o700, recursive: true });
  const input = await open(
    file.source,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  ).catch((error: unknown) => {
    if (hasErrorCode(error, "ENOENT")) {
      throw new Error(`Backup file ${file.path} is missing.`);
    }
    if (hasErrorCode(error, "ELOOP")) {
      throw new Error(`Backup file ${file.path} is a symbolic link.`);
    }
    throw error;
  });
  const hash = createHash("sha256");
  let size = 0;
  try {
    const output = await open(destination, "wx", 0o600);
    try {
      const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) {
          break;
        }
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        await output.write(chunk);
        size += bytesRead;
      }
      await output.sync();
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
  if (file.size !== null && size !== file.size) {
    throw new Error(
      `Backup file ${file.path} is ${String(size)} bytes but its manifest lists ${String(file.size)}.`,
    );
  }
  if (file.sha256 !== null && hash.digest("hex") !== file.sha256) {
    throw new Error(
      `Backup file ${file.path} does not match the sha256 in its manifest.`,
    );
  }
}

interface ColdReference {
  relativePath: string;
}

async function checkDatabase(path: string): Promise<ColdReference[]> {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = database.prepare("PRAGMA quick_check").all();
    const first = rows[0];
    if (
      rows.length !== 1 ||
      first === undefined ||
      first.quick_check !== "ok"
    ) {
      throw new Error(
        `SQLite quick_check reported ${JSON.stringify(rows.slice(0, 3))}`,
      );
    }
    const table = database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cold_thread_archives'",
      )
      .get();
    if (table === undefined) {
      return [];
    }
    return database
      .prepare(
        "SELECT relative_path FROM cold_thread_archives WHERE relative_path IS NOT NULL",
      )
      .all()
      .map((row) => {
        if (typeof row.relative_path !== "string") {
          throw new Error("A cold history row has a non-text file path.");
        }
        return { relativePath: row.relative_path };
      });
  } finally {
    database.close();
  }
}

async function removeDatabaseSidecars(databasePath: string): Promise<void> {
  for (const suffix of DATABASE_SIDECAR_SUFFIXES) {
    await rm(`${databasePath}${suffix}`, { force: true });
  }
}

const SWAP_NAMES: readonly string[] = [
  DATABASE_FILE_NAME,
  ...DATABASE_SIDECAR_SUFFIXES.map(
    (suffix) => `${DATABASE_FILE_NAME}${suffix}`,
  ),
  DB_BACKUP_BUNDLE_COLD_HISTORY_DIR,
];
const INSTALL_NAMES: readonly string[] = [
  DATABASE_FILE_NAME,
  DB_BACKUP_BUNDLE_COLD_HISTORY_DIR,
];

async function fsyncDirectory(path: string): Promise<void> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if (process.platform === "win32") {
      return;
    }
    throw error;
  }
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function assertRecoverableMarker(
  dataDir: string,
  marker: DbBackupRestoringMarker,
): void {
  const owned = (path: string, prefix: string): boolean =>
    dirname(path) === dataDir && basename(path).startsWith(prefix);
  if (
    !owned(marker.stagingPath, RESTORE_STAGING_PREFIX) ||
    !owned(marker.rollbackPath, RESTORE_ROLLBACK_PREFIX)
  ) {
    throw new Error(
      "its paths are not restore directories of this data directory",
    );
  }
  for (const name of [...marker.moved, ...marker.installs]) {
    if (!SWAP_NAMES.includes(name)) {
      throw new Error(`it names ${name}, which a restore never moves`);
    }
  }
}

export interface RestoreRecoveryResult {
  identity: "dead" | "unknown";
  name: string;
  phase: DbBackupRestoringMarker["phase"];
  pid: number;
  removed: string[];
  restored: string[];
  rollbackPath: string;
}

async function undoSwap(
  dataDir: string,
  marker: DbBackupRestoringMarker,
): Promise<{ removed: string[]; restored: string[] }> {
  const removed: string[] = [];
  const restored: string[] = [];
  const aside = (name: string): string => join(marker.rollbackPath, name);
  let installedDatabase = false;
  for (const name of marker.installs) {
    if ((await pathExists(aside(name))) || !marker.moved.includes(name)) {
      const target = join(dataDir, name);
      if (await pathExists(target)) {
        await rm(target, { force: true, recursive: true });
        removed.push(name);
      }
      installedDatabase ||= name === DATABASE_FILE_NAME;
    }
  }
  if (installedDatabase) {
    for (const suffix of DATABASE_SIDECAR_SUFFIXES) {
      const sidecar = `${DATABASE_FILE_NAME}${suffix}`;
      if (!marker.moved.includes(sidecar)) {
        await rm(join(dataDir, sidecar), { force: true });
      }
    }
  }
  for (const name of [...marker.moved].reverse()) {
    if (!(await pathExists(aside(name)))) {
      continue;
    }
    await rm(join(dataDir, name), { force: true, recursive: true });
    await rename(aside(name), join(dataDir, name));
    restored.push(name);
  }
  await fsyncDirectory(dataDir);
  await rm(join(marker.rollbackPath, RESTORE_RECORD_FILE_NAME), {
    force: true,
  });
  if (await pathExists(marker.rollbackPath)) {
    await rmdir(marker.rollbackPath);
  }
  return { removed, restored };
}

export interface RecoverInterruptedDbRestoreOptions {
  forceUnknown?: boolean;
}

export async function recoverInterruptedDbRestore(
  dataDir: string,
  log: (message: string) => void = (message) =>
    process.stderr.write(`${message}\n`),
  options: RecoverInterruptedDbRestoreOptions = {},
): Promise<RestoreRecoveryResult | null> {
  const marker = readDbBackupRestoring(dataDir);
  if (marker === null) {
    return null;
  }
  const state = classifyDbBackupRestoring(marker);
  if (state === "live") {
    throw new Error(
      describeLiveDbBackupRestoring(dataDir, marker, "try again"),
    );
  }
  if (state === "unknown" && options.forceUnknown !== true) {
    throw new Error(
      describeUnknownDbBackupRestoring(dataDir, marker, "try again"),
    );
  }
  const refuse = (reason: string): Error =>
    new Error(
      `A database backup restore of ${marker.name} was interrupted and ${dataDir} could not be recovered: ${reason}. Do not start ${BRAND_CLI} yet. The previous data is in ${marker.rollbackPath}. After you resolve that, run ${formatDbRestoreRecoverCommand({ force: state === "unknown" })} to retry. Manual fallback: ${formatDbRestoreManualRecovery(dataDir, marker)}`,
    );
  try {
    assertRecoverableMarker(dataDir, marker);
    const undone =
      marker.phase === "swapping"
        ? await undoSwap(dataDir, marker)
        : { removed: [], restored: [] };
    await rm(marker.stagingPath, { force: true, recursive: true });
    clearDbBackupRestoring(dataDir);
    log(
      marker.phase === "swapping"
        ? `Recovered an interrupted restore of ${marker.name}: put back ${undone.restored.join(", ") || "nothing"} from ${marker.rollbackPath} and removed ${undone.removed.join(", ") || "nothing"} that the restore had installed.`
        : `Recovered an interrupted restore of ${marker.name}: removed its staging copy ${marker.stagingPath}. The data directory was not changed.`,
    );
    return {
      ...undone,
      identity: state,
      name: marker.name,
      phase: marker.phase,
      pid: marker.pid,
      rollbackPath: marker.rollbackPath,
    };
  } catch (error) {
    throw refuse(error instanceof Error ? error.message : String(error));
  }
}

async function sweepStagingDirectories(
  dataDir: string,
  owned: string,
): Promise<void> {
  for (const entry of await readdir(dataDir)) {
    const path = join(dataDir, entry);
    if (entry.startsWith(RESTORE_STAGING_PREFIX) && path !== owned) {
      await rm(path, { force: true, recursive: true });
    }
  }
}

async function claimRestoreMarker(
  dataDir: string,
  marker: DbBackupRestoringMarker,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      createDbBackupRestoring(dataDir, marker);
      return;
    } catch (error) {
      if (!isDbBackupRestoringExistsError(error) || attempt > 0) {
        throw error;
      }
      await recoverInterruptedDbRestore(dataDir);
    }
  }
}

async function availableBytesOf(directory: string): Promise<number> {
  const stats = await statfs(directory);
  return Number(stats.bavail) * Number(stats.bsize);
}

async function verifyInstalled(
  dataDir: string,
  plan: RestorePlan,
): Promise<void> {
  const databasePath = join(dataDir, DATABASE_FILE_NAME);
  for (const file of plan.files) {
    const installedStats = await stat(join(dataDir, ...file.path.split("/")));
    if (file.size !== null && installedStats.size !== file.size) {
      throw new Error(`The restored file ${file.path} has the wrong size.`);
    }
  }
  for (const suffix of DATABASE_SIDECAR_SUFFIXES) {
    if (await pathExists(`${databasePath}${suffix}`)) {
      throw new Error(
        `The restored database already has a ${suffix} file; it was not part of the backup.`,
      );
    }
  }
  const references = await checkDatabase(databasePath);
  const installed = new Set([
    ...plan.files.map((file) => file.path),
    ...plan.missingColdFiles.map((file) => file.path),
  ]);
  for (const reference of references) {
    if (!installed.has(reference.relativePath)) {
      throw new Error(
        `The restored database references ${reference.relativePath}, which the backup does not contain.`,
      );
    }
  }
  await removeDatabaseSidecars(databasePath);
}

export async function restoreDbBackup(
  dataDir: string,
  name: string,
  hooks: RestoreDbBackupHooks = {},
): Promise<RestoreDbBackupResult> {
  await assertNoRunningBb(dataDir);
  await recoverInterruptedDbRestore(dataDir);
  const entry = listDbBackups(dataDir).find(
    (candidate) => candidate.name === name,
  );
  if (entry === undefined) {
    throw new Error(
      `No database backup named ${name} in ${formatDbBackupsDir(dataDir)}. List them with ${BRAND_CLI} maintenance db-backups list.`,
    );
  }
  const suffix = `${formatUtcStamp(new Date())}-${randomBytes(3).toString("hex")}`;
  const stagingDir = join(dataDir, `${RESTORE_STAGING_PREFIX}${suffix}`);
  const rollbackDir = join(dataDir, `${RESTORE_ROLLBACK_PREFIX}${suffix}`);
  let marker: DbBackupRestoringMarker = {
    ...readOwnDbBackupRestoreOwner(),
    installs: [],
    moved: [],
    name: entry.name,
    phase: "staging",
    rollbackPath: rollbackDir,
    stagingPath: stagingDir,
  };
  await hooks.beforeMarker?.();
  await claimRestoreMarker(dataDir, marker);
  let keepMarker = false;
  try {
    await sweepStagingDirectories(dataDir, stagingDir);
    const plan =
      entry.format === "bundle"
        ? await readBundlePlan(entry)
        : readLegacyPlan(entry);
    const neededBytes = plan.files.reduce(
      (total, file) => total + (file.size ?? 0),
      entry.format === "legacy" ? entry.sizeBytes : 0,
    );
    const available = await (hooks.availableBytes ?? availableBytesOf)(dataDir);
    if (available < neededBytes) {
      throw new Error(
        `Restoring ${entry.name} needs ${String(neededBytes)} bytes free in ${dataDir}; ${String(available)} bytes are available. Free space, then try again.`,
      );
    }
    await mkdir(stagingDir, { mode: 0o700 });
    const stagedDirectories = new Set<string>([stagingDir]);
    for (const file of plan.files) {
      const destination = join(stagingDir, ...file.path.split("/"));
      await copyVerified(file, destination);
      for (
        let directory = dirname(destination);
        directory !== stagingDir;
        directory = dirname(directory)
      ) {
        stagedDirectories.add(directory);
      }
    }
    for (const directory of stagedDirectories) {
      await fsyncDirectory(directory);
    }
    const references = await checkDatabase(
      join(stagingDir, DATABASE_FILE_NAME),
    );
    await removeDatabaseSidecars(join(stagingDir, DATABASE_FILE_NAME));
    const planned = new Set([
      ...plan.files.map((file) => file.path),
      ...plan.missingColdFiles.map((file) => file.path),
    ]);
    for (const reference of references) {
      if (entry.format === "legacy") {
        throw new Error(
          `${entry.name} references cold history files that a database-only backup does not contain. It cannot restore this data directory.`,
        );
      }
      if (!planned.has(reference.relativePath)) {
        throw new Error(
          `${entry.name} references ${reference.relativePath}, which the bundle does not contain.`,
        );
      }
    }
    await hooks.afterStage?.();

    await assertNoRunningBb(dataDir);
    await mkdir(rollbackDir, { mode: 0o700 });
    const moved: string[] = [];
    for (const swapName of SWAP_NAMES) {
      if (await pathExists(join(dataDir, swapName))) {
        moved.push(swapName);
      }
    }
    const installs: string[] = [];
    for (const installName of INSTALL_NAMES) {
      if (await pathExists(join(stagingDir, installName))) {
        installs.push(installName);
      }
    }
    marker = { ...marker, installs, moved, phase: "swapping" };
    writeDbBackupRestoring(dataDir, marker);
    try {
      for (const swapName of moved) {
        await rename(join(dataDir, swapName), join(rollbackDir, swapName));
        await hooks.afterMoveAsideEntry?.(swapName);
      }
      await fsyncDirectory(dataDir);
      await fsyncDirectory(rollbackDir);
      await hooks.afterMoveAside?.();
      for (const installName of installs) {
        await rename(join(stagingDir, installName), join(dataDir, installName));
      }
      await fsyncDirectory(dataDir);
      await hooks.afterInstall?.();
      await verifyInstalled(dataDir, plan);
      if (moved.length > 0) {
        await writeFile(
          join(rollbackDir, RESTORE_RECORD_FILE_NAME),
          `${JSON.stringify({
            name: entry.name,
            pid: process.pid,
            restoredAt: new Date().toISOString(),
            result: "restored",
          })}\n`,
          { flag: "wx", mode: 0o600 },
        );
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      try {
        await undoSwap(dataDir, marker);
      } catch (rollbackError) {
        keepMarker = true;
        throw new Error(
          `Restoring ${entry.name} failed (${reason}) and the previous data could not be put back (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}). The previous data is in ${rollbackDir}. The next ${BRAND_CLI} start or restore retries the put-back.`,
          { cause: error },
        );
      }
      throw new Error(
        `Restoring ${entry.name} failed and the previous data was put back: ${reason}`,
        { cause: error },
      );
    }
    clearDbBackupInProgress(formatDbBackupsDir(dataDir));
    return {
      coldFileCount: plan.files.filter((file) =>
        file.path.startsWith(`${DB_BACKUP_BUNDLE_COLD_HISTORY_DIR}/`),
      ).length,
      format: entry.format,
      missingColdFiles: plan.missingColdFiles,
      name: entry.name,
      rollbackPath: moved.length > 0 ? rollbackDir : null,
    };
  } finally {
    await rm(stagingDir, { force: true, recursive: true });
    if (!keepMarker) {
      clearDbBackupRestoring(dataDir);
    }
    if (
      (await pathExists(rollbackDir)) &&
      (await readdir(rollbackDir)).length === 0
    ) {
      await rmdir(rollbackDir);
    }
  }
}
