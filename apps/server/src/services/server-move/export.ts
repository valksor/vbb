import Database from "better-sqlite3";
import { mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  countAppliedMigrations,
  getExperiments,
  type DbConnection,
} from "@bb/db";
import { HOST_DAEMON_PROTOCOL_VERSION } from "@bb/host-daemon-contract";
import {
  describeMissingColdFile,
  listServerOwnedEntries,
  writeServerArchive,
  type ServerArchiveMissingColdFile,
  type ServerArchiveSourceFile,
} from "@bb/server-archive";
import type { ServerLogger } from "../../types.js";
import type { ColdStorageService } from "../threads/cold-storage.js";
import { collectReferencedColdFiles } from "./export-cold-files.fork.js";
import { listOldCopyEntries } from "./switch.js";

export const SERVER_EXPORT_WORK_DIR_NAME = "server-export";
const SERVER_DATABASE_ARCHIVE_PATH = "bb.db";
const SNAPSHOT_DIR_NAME = "snapshot";
const COLD_HISTORY_OLD_COPY_ENTRY = "cold-history";

export interface ExportServerArchiveArgs {
  appVersion: string;
  coldStorage: Pick<ColdStorageService, "acquireColdFileLease">;
  dataDir: string;
  db: DbConnection;
  fileName: string;
  logger: Pick<ServerLogger, "warn">;
  now: number;
  sourceServerHostId: string | null;
  workDir: string;
}

export interface ServerArchiveExport {
  missingColdFiles: ServerArchiveMissingColdFile[];
  oldCopyEntries: string[];
  path: string;
  sha256: string;
  sizeBytes: number;
  skippedPaths: string[];
}

async function snapshotPluginDatabase(
  sourcePath: string,
  destinationPath: string,
): Promise<void> {
  await mkdir(dirname(destinationPath), { recursive: true });
  const connection = new Database(sourcePath, {
    fileMustExist: true,
    readonly: true,
  });
  try {
    await connection.backup(destinationPath);
  } finally {
    connection.close();
  }
}

export async function exportServerArchive(
  args: ExportServerArchiveArgs,
): Promise<ServerArchiveExport> {
  const snapshotDir = join(args.workDir, SNAPSHOT_DIR_NAME);
  await rm(snapshotDir, { force: true, recursive: true });
  await mkdir(snapshotDir, { recursive: true });
  const releaseColdFiles = args.coldStorage.acquireColdFileLease();
  try {
    const databaseSnapshotPath = join(
      snapshotDir,
      SERVER_DATABASE_ARCHIVE_PATH,
    );
    await args.db.$client.backup(databaseSnapshotPath);
    const coldFiles = await collectReferencedColdFiles({
      dataDir: args.dataDir,
      snapshotDatabasePath: databaseSnapshotPath,
      workDir: snapshotDir,
    });
    for (const gap of coldFiles.missing) {
      args.logger.warn(
        { path: gap.path, reason: gap.reason, threadId: gap.threadId },
        describeMissingColdFile(gap),
      );
    }
    const migrationCount = countAppliedMigrations(args.db);
    const inventory = await listServerOwnedEntries(args.dataDir);
    if (inventory.skippedPaths.length > 0) {
      args.logger.warn(
        { dataDir: args.dataDir, skippedPaths: inventory.skippedPaths },
        "Server export skipped symbolic links and special files",
      );
    }
    const files: ServerArchiveSourceFile[] = [
      {
        archivePath: SERVER_DATABASE_ARCHIVE_PATH,
        sourcePath: databaseSnapshotPath,
      },
    ];
    for (const entry of inventory.entries) {
      for (const file of entry.files) {
        if (file.path === SERVER_DATABASE_ARCHIVE_PATH) {
          continue;
        }
        if (!file.sqliteDatabase) {
          files.push({ archivePath: file.path, sourcePath: file.absolutePath });
          continue;
        }
        const snapshotPath = join(snapshotDir, ...file.path.split("/"));
        await snapshotPluginDatabase(file.absolutePath, snapshotPath);
        files.push({ archivePath: file.path, sourcePath: snapshotPath });
      }
    }
    files.push(...coldFiles.files);
    const outPath = join(args.workDir, args.fileName);
    const result = await writeServerArchive({
      outPath,
      files,
      manifest: {
        createdAt: args.now,
        bbVersion: args.appVersion,
        protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
        migrationCount,
        sourceDataDir: args.dataDir,
        sourceServerHostId: args.sourceServerHostId,
        serverMoveExperiment: getExperiments(args.db).serverMove,
        ...(coldFiles.missing.length > 0
          ? { missingColdFiles: coldFiles.missing }
          : {}),
      },
    });
    const oldCopyEntries = listOldCopyEntries(inventory.entries);
    if (coldFiles.files.length > 0) {
      oldCopyEntries.push(COLD_HISTORY_OLD_COPY_ENTRY);
      oldCopyEntries.sort();
    }
    return {
      missingColdFiles: coldFiles.missing,
      oldCopyEntries,
      path: outPath,
      sha256: result.sha256,
      sizeBytes: result.sizeBytes,
      skippedPaths: inventory.skippedPaths,
    };
  } finally {
    releaseColdFiles();
    await rm(snapshotDir, { force: true, recursive: true });
  }
}

export async function removeLeftoverServerExportWorkDirs(args: {
  dataDir: string;
  logger: Pick<ServerLogger, "warn">;
}): Promise<string[]> {
  const root = join(args.dataDir, SERVER_EXPORT_WORK_DIR_NAME);
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return [];
    }
    throw error;
  }
  for (const name of names) {
    await rm(join(root, name), { force: true, recursive: true });
  }
  await rm(root, { force: true, recursive: true });
  if (names.length > 0) {
    args.logger.warn(
      { removed: names, root },
      "Removed work directories that an earlier server export left behind; they held a copy of the cold history",
    );
  }
  return names;
}
