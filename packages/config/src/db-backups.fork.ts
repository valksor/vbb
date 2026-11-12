import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { BRAND_DB_BACKUP_DIR_NAME, formatBrandStateDir } from "./brand.fork.js";
import { isProcessRunning } from "./verified-process-stop.js";

export const PINNED_PREFIX = "bb-pre-vbb-";
export const ROLLING_PREFIX = "bb-";
export const BACKUP_SUFFIX = ".db";
export const BUNDLE_SUFFIX = ".bundle";
export const BUNDLE_PARTIAL_SUFFIX = ".bundle.partial";

const IN_PROGRESS_FILE_NAME = "in-progress.json";
const RESTORING_FILE_NAME = "restoring.json";

export type DbBackupKind = "pinned" | "rolling";
export type DbBackupFormat = "bundle" | "legacy";

export interface DbBackupEntry {
  createdAt: Date;
  format: DbBackupFormat;
  kind: DbBackupKind;
  name: string;
  path: string;
  sizeBytes: number;
}

export function formatDbBackupsDir(dataDir: string): string {
  return join(formatBrandStateDir(dataDir), BRAND_DB_BACKUP_DIR_NAME);
}

export function formatUtcStamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d+Z$/u, "Z");
}

function parseUtcStamp(stamp: string): Date | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u.exec(stamp);
  if (match === null) {
    return null;
  }
  return new Date(
    Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    ),
  );
}

export function classifyBackupName(name: string): {
  createdAt: Date;
  format: DbBackupFormat;
  kind: DbBackupKind;
  tag: string | null;
} | null {
  const format: DbBackupFormat | null = name.endsWith(BUNDLE_SUFFIX)
    ? "bundle"
    : name.endsWith(BACKUP_SUFFIX)
      ? "legacy"
      : null;
  if (format === null) {
    return null;
  }
  const suffix = format === "bundle" ? BUNDLE_SUFFIX : BACKUP_SUFFIX;
  const stem = name.slice(0, -suffix.length);
  if (stem.startsWith(PINNED_PREFIX)) {
    const createdAt = parseUtcStamp(stem.slice(PINNED_PREFIX.length));
    return createdAt === null
      ? null
      : { createdAt, format, kind: "pinned", tag: null };
  }
  const match = /^bb-(\d{8}T\d{6}Z)-(.+)$/u.exec(stem);
  if (match === null) {
    return null;
  }
  const createdAt = parseUtcStamp(match[1] ?? "");
  return createdAt === null
    ? null
    : { createdAt, format, kind: "rolling", tag: match[2] ?? null };
}

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

export function measureDbBackupBytes(path: string): number {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (isMissingPathError(error)) {
      return 0;
    }
    throw error;
  }
  if (!stats.isDirectory()) {
    return stats.size;
  }
  let total = 0;
  for (const name of readdirSync(path)) {
    total += measureDbBackupBytes(join(path, name));
  }
  return total;
}

export function listDbBackups(dataDir: string): DbBackupEntry[] {
  const directory = formatDbBackupsDir(dataDir);
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  const entries: DbBackupEntry[] = [];
  for (const name of names) {
    const classified = classifyBackupName(name);
    if (classified === null) {
      continue;
    }
    const path = join(directory, name);
    if (classified.format === "bundle" && !statSync(path).isDirectory()) {
      continue;
    }
    entries.push({
      createdAt: classified.createdAt,
      format: classified.format,
      kind: classified.kind,
      name,
      path,
      sizeBytes:
        classified.format === "bundle"
          ? measureDbBackupBytes(path)
          : statSync(path).size,
    });
  }
  return entries.sort(
    (left, right) => left.createdAt.getTime() - right.createdAt.getTime(),
  );
}

export function readDbBackupInProgressName(directory: string): string | null {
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

export function writeDbBackupInProgress(
  directory: string,
  rollingName: string,
): void {
  writeFileSync(
    join(directory, IN_PROGRESS_FILE_NAME),
    `${JSON.stringify({ rolling: rollingName })}\n`,
    { mode: 0o600 },
  );
}

export function clearDbBackupInProgress(directory: string): void {
  rmSync(join(directory, IN_PROGRESS_FILE_NAME), { force: true });
}

function readRestoringName(directory: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      readFileSync(join(directory, RESTORING_FILE_NAME), "utf8"),
    );
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const { name, pid } = parsed as { name?: unknown; pid?: unknown };
  return typeof name === "string" &&
    name.length > 0 &&
    typeof pid === "number" &&
    Number.isInteger(pid) &&
    pid > 0 &&
    isProcessRunning(pid)
    ? name
    : null;
}

export function writeDbBackupRestoring(dataDir: string, name: string): void {
  const directory = formatDbBackupsDir(dataDir);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  writeFileSync(
    join(directory, RESTORING_FILE_NAME),
    `${JSON.stringify({ name, pid: process.pid })}\n`,
    { mode: 0o600 },
  );
}

export function clearDbBackupRestoring(dataDir: string): void {
  rmSync(join(formatDbBackupsDir(dataDir), RESTORING_FILE_NAME), {
    force: true,
  });
}

export function listDbBackupNamesInUse(dataDir: string): ReadonlySet<string> {
  const directory = formatDbBackupsDir(dataDir);
  const names = new Set<string>();
  const migrating = readDbBackupInProgressName(directory);
  if (migrating !== null) {
    names.add(migrating);
  }
  const restoring = readRestoringName(directory);
  if (restoring !== null) {
    names.add(restoring);
  }
  return names;
}

export function removeDbBackup(entry: DbBackupEntry): void {
  rmSync(entry.path, { force: true, recursive: entry.format === "bundle" });
}

export function pruneDbBackups(
  dataDir: string,
  options: { includePinned: boolean },
): DbBackupEntry[] {
  const removed: DbBackupEntry[] = [];
  const inUse = listDbBackupNamesInUse(dataDir);
  for (const entry of listDbBackups(dataDir)) {
    if (
      (entry.kind === "pinned" && !options.includePinned) ||
      inUse.has(entry.name)
    ) {
      continue;
    }
    removeDbBackup(entry);
    removed.push(entry);
  }
  return removed;
}
