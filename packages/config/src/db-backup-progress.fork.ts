import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  BRAND_DB_BACKUP_PROGRESS_FILE_NAME,
  formatBrandStateDir,
} from "./brand.fork.js";
import { isProcessRunning } from "./verified-process-stop.js";

export const DB_BACKUP_CHECK_INTERVAL_MS = 10_000;
export const DB_BACKUP_STALL_LIMIT_MS = 60_000;

const dbBackupProgressSchema = z
  .object({
    partialPath: z.string().min(1),
    pid: z.number().int().positive(),
    targetBytes: z.number().int().nonnegative(),
  })
  .strict();
export type DbBackupProgress = z.infer<typeof dbBackupProgressSchema>;

export function formatDbBackupProgressPath(dataDir: string): string {
  return join(formatBrandStateDir(dataDir), BRAND_DB_BACKUP_PROGRESS_FILE_NAME);
}

export function writeDbBackupProgress(
  dataDir: string,
  progress: DbBackupProgress,
): void {
  mkdirSync(formatBrandStateDir(dataDir), { recursive: true });
  writeFileSync(
    formatDbBackupProgressPath(dataDir),
    `${JSON.stringify(dbBackupProgressSchema.parse(progress))}\n`,
  );
}

export function clearDbBackupProgress(dataDir: string): void {
  rmSync(formatDbBackupProgressPath(dataDir), { force: true });
}

export function readDbBackupProgress(dataDir: string): DbBackupProgress | null {
  try {
    return dbBackupProgressSchema.parse(
      JSON.parse(readFileSync(formatDbBackupProgressPath(dataDir), "utf8")),
    );
  } catch {
    return null;
  }
}

function readPartialBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function formatDbBackupProgressMessage(
  partialBytes: number,
  targetBytes: number,
): string {
  const gigabytes = (bytes: number): string => (bytes / 1e9).toFixed(1);
  return `Backing up the database before migrating (${gigabytes(partialBytes)}/${gigabytes(targetBytes)} GB)…`;
}

export interface DbBackupWatcherOptions {
  dataDir: string;
  intervalMs?: number;
  isRunning?: (pid: number) => boolean;
  now?: () => number;
  onProgress?: (message: string) => void;
  stallLimitMs?: number;
}

export type DbBackupWatchResult = number | "finished" | null;

export function createDbBackupWatcher(
  options: DbBackupWatcherOptions,
): () => DbBackupWatchResult {
  const isRunning = options.isRunning ?? isProcessRunning;
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? DB_BACKUP_CHECK_INTERVAL_MS;
  const stallLimitMs = options.stallLimitMs ?? DB_BACKUP_STALL_LIMIT_MS;
  let lastBytes = -1;
  let lastGrowthAt = now();
  let observed = false;
  return () => {
    const progress = readDbBackupProgress(options.dataDir);
    if (progress === null) {
      const finished = observed;
      observed = false;
      return finished ? "finished" : null;
    }
    if (!isRunning(progress.pid)) {
      return null;
    }
    observed = true;
    const bytes = readPartialBytes(progress.partialPath);
    if (bytes > lastBytes) {
      lastBytes = bytes;
      lastGrowthAt = now();
    } else if (now() - lastGrowthAt >= stallLimitMs) {
      return null;
    }
    options.onProgress?.(
      formatDbBackupProgressMessage(bytes, progress.targetBytes),
    );
    return intervalMs;
  };
}
