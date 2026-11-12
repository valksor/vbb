import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { BRAND_DB_BACKUP_DIR_NAME, formatBrandStateDir } from "./brand.fork.js";

export const PINNED_PREFIX = "bb-pre-vbb-";
export const ROLLING_PREFIX = "bb-";
export const BACKUP_SUFFIX = ".db";

export type DbBackupKind = "pinned" | "rolling";

export interface DbBackupEntry {
  createdAt: Date;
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

export function classifyBackupName(
  name: string,
): { createdAt: Date; kind: DbBackupKind; tag: string | null } | null {
  if (!name.endsWith(BACKUP_SUFFIX)) {
    return null;
  }
  const stem = name.slice(0, -BACKUP_SUFFIX.length);
  if (stem.startsWith(PINNED_PREFIX)) {
    const createdAt = parseUtcStamp(stem.slice(PINNED_PREFIX.length));
    return createdAt === null ? null : { createdAt, kind: "pinned", tag: null };
  }
  const match = /^bb-(\d{8}T\d{6}Z)-(.+)$/u.exec(stem);
  if (match === null) {
    return null;
  }
  const createdAt = parseUtcStamp(match[1] ?? "");
  return createdAt === null
    ? null
    : { createdAt, kind: "rolling", tag: match[2] ?? null };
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
    entries.push({
      createdAt: classified.createdAt,
      kind: classified.kind,
      name,
      path,
      sizeBytes: statSync(path).size,
    });
  }
  return entries.sort(
    (left, right) => left.createdAt.getTime() - right.createdAt.getTime(),
  );
}

export function pruneDbBackups(
  dataDir: string,
  options: { includePinned: boolean },
): DbBackupEntry[] {
  const removed: DbBackupEntry[] = [];
  for (const entry of listDbBackups(dataDir)) {
    if (entry.kind === "pinned" && !options.includePinned) {
      continue;
    }
    rmSync(entry.path, { force: true });
    removed.push(entry);
  }
  return removed;
}
