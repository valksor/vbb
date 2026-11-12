import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  BRAND_DB_BACKUP_PROGRESS_FILE_NAME,
  formatBrandStateDir,
} from "./brand.fork.js";
import { measureDbBackupBytes } from "./db-backups.fork.js";
import { isProcessRunning } from "./verified-process-stop.js";

export const DB_BACKUP_CHECK_INTERVAL_MS = 10_000;
export const DB_BACKUP_STALL_LIMIT_MS = 60_000;

const dbBackupProgressSchema = z
  .object({
    partialPath: z.string().min(1),
    phase: z.enum(["copying", "verifying"]).default("copying"),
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
    return measureDbBackupBytes(path);
  } catch {
    return 0;
  }
}

export const DB_BACKUP_VERIFYING_MESSAGE =
  "Verifying the database backup before migrating…";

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
  let lastReportAt = Number.NEGATIVE_INFINITY;
  let observed = false;
  const report = (message: string): void => {
    const current = now();
    if (current - lastReportAt >= intervalMs) {
      lastReportAt = current;
      options.onProgress?.(message);
    }
  };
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
    if (progress.phase === "verifying") {
      report(DB_BACKUP_VERIFYING_MESSAGE);
      return intervalMs;
    }
    const bytes = readPartialBytes(progress.partialPath);
    if (bytes > lastBytes) {
      lastBytes = bytes;
      lastGrowthAt = now();
    } else if (now() - lastGrowthAt >= stallLimitMs) {
      return null;
    }
    report(formatDbBackupProgressMessage(bytes, progress.targetBytes));
    return intervalMs;
  };
}

export interface DbBackupDeadlineOptions {
  now?: () => number;
  timeoutMs: number;
  watcher: (() => DbBackupWatchResult) | null | undefined;
}

export function createDbBackupDeadline(
  options: DbBackupDeadlineOptions,
): () => boolean {
  const now = options.now ?? Date.now;
  let deadline = now() + options.timeoutMs;
  let finishedSeen = false;
  return () => {
    const sample = options.watcher?.() ?? null;
    if (sample === "finished") {
      finishedSeen = true;
    }
    if (now() <= deadline) {
      return false;
    }
    if (finishedSeen) {
      finishedSeen = false;
      deadline = now() + options.timeoutMs;
      return false;
    }
    if (typeof sample === "number") {
      deadline = now() + sample;
      return false;
    }
    return true;
  };
}
