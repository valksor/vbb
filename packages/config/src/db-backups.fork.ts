import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { spawnHostProcessSync } from "@bb/process-utils/host-process";
import { z } from "zod";
import {
  BRAND_CLI,
  BRAND_DB_BACKUP_DIR_NAME,
  formatBrandStateDir,
} from "./brand.fork.js";
import { isProcessRunning } from "./verified-process-stop.js";

export const PINNED_PREFIX = "bb-pre-vbb-";
export const ROLLING_PREFIX = "bb-";
export const BACKUP_SUFFIX = ".db";
export const BUNDLE_SUFFIX = ".bundle";
export const BUNDLE_PARTIAL_SUFFIX = ".bundle.partial";

export const RESTORE_STAGING_PREFIX = "db-restore-staging-";
export const RESTORE_ROLLBACK_PREFIX = "db-restore-rollback-";
export const RESTORE_RECORD_FILE_NAME = "restore.json";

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

export interface DbRestoreRollbackEntry {
  createdAt: Date;
  kind: "rollback";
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

function isNotDirectoryError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOTDIR"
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
    const stats = lstatSync(path);
    if (
      classified.format === "bundle" ? !stats.isDirectory() : !stats.isFile()
    ) {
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
          : stats.size,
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

const BOOT_TIME_TOLERANCE_MS = 5 * 60_000;

export interface ProcessStartTimeCommand {
  args: string[];
  command: string;
}

export function buildProcessStartTimeCommand(
  pid: number,
  platform: NodeJS.Platform,
): ProcessStartTimeCommand {
  if (platform === "win32") {
    return {
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-Process -Id ${String(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
      ],
      command: "powershell.exe",
    };
  }
  return {
    args: ["-o", "lstart=", "-p", String(pid)],
    command: "ps",
  };
}

const ISO_START_TIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;
const LSTART_PATTERN =
  /^[A-Z][a-z]{2} [A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/u;

export function parseProcessStartTime(output: string): string | null {
  const text = output.trim();
  if (!ISO_START_TIME_PATTERN.test(text) && !LSTART_PATTERN.test(text)) {
    return null;
  }
  const startedAt = new Date(text);
  return Number.isNaN(startedAt.getTime()) ? null : startedAt.toISOString();
}

export function readProcessStartedAt(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const { args, command } = buildProcessStartTimeCommand(pid, platform);
  const result = spawnHostProcessSync(command, args, {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
  });
  if (result.error != null || result.status !== 0) {
    return null;
  }
  return typeof result.stdout === "string"
    ? parseProcessStartTime(result.stdout)
    : null;
}

export function readBootTimeMs(): number {
  return Math.round(Date.now() - uptime() * 1_000);
}

export interface DbBackupRestoreOwner {
  bootedAt: number;
  pid: number;
  pidStartedAt: string | null;
}

export function readOwnDbBackupRestoreOwner(): DbBackupRestoreOwner {
  return {
    bootedAt: readBootTimeMs(),
    pid: process.pid,
    pidStartedAt: readProcessStartedAt(process.pid),
  };
}

const restoringMarkerSchema = z
  .object({
    bootedAt: z.number().int().positive(),
    installs: z.array(z.string().min(1)),
    moved: z.array(z.string().min(1)),
    name: z.string().min(1),
    phase: z.enum(["staging", "swapping"]),
    pid: z.number().int().positive(),
    pidStartedAt: z.string().min(1).nullable(),
    rollbackPath: z.string().min(1),
    stagingPath: z.string().min(1),
  })
  .strict();
export type DbBackupRestoringMarker = z.infer<typeof restoringMarkerSchema>;

export function formatDbBackupRestoringPath(dataDir: string): string {
  return join(formatDbBackupsDir(dataDir), RESTORING_FILE_NAME);
}

export function readDbBackupRestoring(
  dataDir: string,
): DbBackupRestoringMarker | null {
  const path = formatDbBackupRestoringPath(dataDir);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isMissingPathError(error) || isNotDirectoryError(error)) {
      return null;
    }
    throw new Error(
      `${path} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return restoringMarkerSchema.parse(JSON.parse(text));
  } catch (error) {
    throw new Error(
      `${path} is not a valid restore marker (${error instanceof Error ? error.message : String(error)}). A database backup restore may have been interrupted. Check ${dataDir} for db-restore-rollback-* and db-restore-staging-* directories before you remove the marker.`,
    );
  }
}

function fsyncPath(path: string): void {
  const descriptor = openSync(path, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function serializeRestoringMarker(marker: DbBackupRestoringMarker): string {
  return `${JSON.stringify(restoringMarkerSchema.parse(marker))}\n`;
}

export function createDbBackupRestoring(
  dataDir: string,
  marker: DbBackupRestoringMarker,
): void {
  const directory = formatDbBackupsDir(dataDir);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const descriptor = openSync(
    formatDbBackupRestoringPath(dataDir),
    "wx",
    0o600,
  );
  try {
    writeSync(descriptor, serializeRestoringMarker(marker));
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  if (process.platform !== "win32") {
    fsyncPath(directory);
  }
}

export function isDbBackupRestoringExistsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "EEXIST"
  );
}

export function writeDbBackupRestoring(
  dataDir: string,
  marker: DbBackupRestoringMarker,
): void {
  const directory = formatDbBackupsDir(dataDir);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const path = formatDbBackupRestoringPath(dataDir);
  const temporary = `${path}.${String(process.pid)}.tmp`;
  const descriptor = openSync(temporary, "w", 0o600);
  try {
    writeSync(descriptor, serializeRestoringMarker(marker));
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(temporary, path);
  if (process.platform !== "win32") {
    fsyncPath(directory);
  }
}

export function clearDbBackupRestoring(dataDir: string): void {
  rmSync(formatDbBackupRestoringPath(dataDir), { force: true });
}

export type DbBackupRestoringState = "dead" | "live" | "unknown";

export interface DbBackupRestoringProbe {
  isProcessRunning: (pid: number) => boolean;
  readBootTimeMs: () => number;
  readProcessStartedAt: (pid: number) => string | null;
}

const SYSTEM_RESTORING_PROBE: DbBackupRestoringProbe = {
  isProcessRunning,
  readBootTimeMs,
  readProcessStartedAt: (pid) => readProcessStartedAt(pid),
};

export function classifyDbBackupRestoring(
  marker: DbBackupRestoringMarker,
  probe: DbBackupRestoringProbe = SYSTEM_RESTORING_PROBE,
): DbBackupRestoringState {
  if (!probe.isProcessRunning(marker.pid)) {
    return "dead";
  }
  if (
    Math.abs(probe.readBootTimeMs() - marker.bootedAt) > BOOT_TIME_TOLERANCE_MS
  ) {
    return "dead";
  }
  const startedAt = probe.readProcessStartedAt(marker.pid);
  if (marker.pidStartedAt === null || startedAt === null) {
    return "unknown";
  }
  return startedAt === marker.pidStartedAt ? "live" : "dead";
}

export function formatDbRestoreManualRecovery(
  dataDir: string,
  marker: DbBackupRestoringMarker,
): string {
  const markerPath = formatDbBackupRestoringPath(dataDir);
  if (marker.phase === "staging") {
    return `The data directory was not changed. Remove ${marker.stagingPath} and ${markerPath}.`;
  }
  return `Move each of bb.db, bb.db-wal, bb.db-shm, bb.db-journal and cold-history that exists in ${marker.rollbackPath} back into ${dataDir}, replacing the copy there. Leave any of these files that is not in ${marker.rollbackPath} where it is. Then remove ${marker.stagingPath} and ${markerPath}.`;
}

function formatRestoreProcessCheck(pid: number): string {
  return process.platform === "win32"
    ? `tasklist /FI "PID eq ${String(pid)}"`
    : `ps -p ${String(pid)} -o command=`;
}

export function formatDbRestoreRecoverCommand(options: {
  force: boolean;
}): string {
  return `${BRAND_CLI} maintenance db-backups recover${options.force ? " --force" : ""}`;
}

export function describeLiveDbBackupRestoring(
  dataDir: string,
  marker: DbBackupRestoringMarker,
  next: string,
): string {
  return `A database backup restore of ${marker.name} is running in ${dataDir} (pid ${String(marker.pid)}). Wait for it to finish, then ${next}. If you are sure no restore is running (check with ${formatRestoreProcessCheck(marker.pid)}), recover by hand: ${formatDbRestoreManualRecovery(dataDir, marker)}`;
}

export function describeUnknownDbBackupRestoring(
  dataDir: string,
  marker: DbBackupRestoringMarker,
  next: string,
): string {
  return `A database backup restore of ${marker.name} left a marker in ${dataDir}, and the identity of pid ${String(marker.pid)} could not be checked. Do not start ${BRAND_CLI} until you know whether that restore still runs. Check with ${formatRestoreProcessCheck(marker.pid)}. If it is still running, wait for it to finish, then ${next}. If no restore runs, run ${formatDbRestoreRecoverCommand({ force: true })} to recover. Manual fallback: ${formatDbRestoreManualRecovery(dataDir, marker)}`;
}

export function describeDbRestoreBlockingStart(dataDir: string): string | null {
  const marker = readDbBackupRestoring(dataDir);
  if (marker === null) {
    return null;
  }
  const next = `start ${BRAND_CLI} again`;
  switch (classifyDbBackupRestoring(marker)) {
    case "dead":
      return null;
    case "live":
      return describeLiveDbBackupRestoring(dataDir, marker, next);
    case "unknown":
      return describeUnknownDbBackupRestoring(dataDir, marker, next);
  }
}

function readLiveRestoringName(dataDir: string): string | null {
  try {
    const marker = readDbBackupRestoring(dataDir);
    return marker !== null && classifyDbBackupRestoring(marker) !== "dead"
      ? marker.name
      : null;
  } catch {
    return null;
  }
}

export function listDbBackupNamesInUse(dataDir: string): ReadonlySet<string> {
  const directory = formatDbBackupsDir(dataDir);
  const names = new Set<string>();
  const migrating = readDbBackupInProgressName(directory);
  if (migrating !== null) {
    names.add(migrating);
  }
  const restoring = readLiveRestoringName(dataDir);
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

export function listDbRestoreRollbacks(
  dataDir: string,
): DbRestoreRollbackEntry[] {
  let names: string[];
  try {
    names = readdirSync(dataDir);
  } catch (error) {
    if (isMissingPathError(error)) {
      return [];
    }
    throw error;
  }
  const entries: DbRestoreRollbackEntry[] = [];
  for (const name of names) {
    if (!name.startsWith(RESTORE_ROLLBACK_PREFIX)) {
      continue;
    }
    const path = join(dataDir, name);
    const stats = lstatSync(path);
    if (!stats.isDirectory()) {
      continue;
    }
    const stamp = /^(\d{8}T\d{6}Z)-/u.exec(
      name.slice(RESTORE_ROLLBACK_PREFIX.length),
    );
    entries.push({
      createdAt: parseUtcStamp(stamp?.[1] ?? "") ?? stats.mtime,
      kind: "rollback",
      name,
      path,
      sizeBytes: measureDbBackupBytes(path),
    });
  }
  return entries.sort(
    (left, right) => left.createdAt.getTime() - right.createdAt.getTime(),
  );
}

export function pruneDbRestoreRollbacks(
  dataDir: string,
): DbRestoreRollbackEntry[] {
  const needed = readDbBackupRestoring(dataDir)?.rollbackPath;
  const removed: DbRestoreRollbackEntry[] = [];
  for (const entry of listDbRestoreRollbacks(dataDir)) {
    if (entry.path === needed) {
      continue;
    }
    rmSync(entry.path, { force: true, recursive: true });
    removed.push(entry);
  }
  return removed;
}

export function removeDbRestoreCopies(dataDir: string): string[] {
  const removed: string[] = [];
  for (const name of readdirSync(dataDir)) {
    if (
      name.startsWith(RESTORE_ROLLBACK_PREFIX) ||
      name.startsWith(RESTORE_STAGING_PREFIX)
    ) {
      rmSync(join(dataDir, name), { force: true, recursive: true });
      removed.push(name);
    }
  }
  return removed;
}
