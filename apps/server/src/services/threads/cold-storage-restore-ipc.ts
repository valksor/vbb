import {
  validateColdArchiveMetadata,
  type ColdArchiveMetadata,
} from "./cold-storage-format.js";

export interface RestoreChildStart {
  archive: ColdArchiveMetadata & { relativePath: string };
  archivePath: string;
  databasePath: string;
  maxPageCount: number;
  stagingPath: string;
}

export type RestoreChildCommand =
  | { kind: "start"; start: RestoreChildStart }
  | { kind: "publish" };

export type RestoreChildMessage =
  | { kind: "progress"; processedRows: number; totalRows: number }
  | { kind: "prepared"; processedRows: number; totalRows: number }
  | { cleanupWarning?: string; kind: "published"; restoredRows: number }
  | { code: string | null; kind: "failed"; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value > 0;
}

function isSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 0;
}

function isProgress(value: Record<string, unknown>): boolean {
  return (
    isCount(value.processedRows) &&
    isPositiveSafeInteger(value.totalRows) &&
    value.processedRows <= value.totalRows
  );
}

function parseArchive(
  value: Record<string, unknown>,
): RestoreChildStart["archive"] {
  const maxLineBytes = value.maxLineBytes;
  if (
    typeof value.threadId !== "string" ||
    typeof value.relativePath !== "string" ||
    typeof value.digest !== "string" ||
    !isSafeInt(value.formatVersion) ||
    !isSafeInt(value.dataVersion) ||
    !isSafeInt(value.rowCount) ||
    !isSafeInt(value.firstSequence) ||
    !isSafeInt(value.lastSequence) ||
    !isSafeInt(value.uncompressedBytes) ||
    (maxLineBytes !== undefined &&
      maxLineBytes !== null &&
      !isSafeInt(maxLineBytes))
  ) {
    throw new Error("Restore child received invalid start data.");
  }
  const archive: RestoreChildStart["archive"] = {
    dataVersion: value.dataVersion,
    digest: value.digest,
    firstSequence: value.firstSequence,
    formatVersion: value.formatVersion,
    lastSequence: value.lastSequence,
    maxLineBytes,
    relativePath: value.relativePath,
    rowCount: value.rowCount,
    threadId: value.threadId,
    uncompressedBytes: value.uncompressedBytes,
  };
  validateColdArchiveMetadata(archive, archive.threadId);
  return archive;
}

export function parseRestoreChildCommand(value: unknown): RestoreChildCommand {
  if (!isRecord(value) || !isNonEmptyString(value.kind)) {
    throw new Error("Restore child received an invalid IPC message.");
  }
  if (value.kind === "publish") {
    if (Object.keys(value).length !== 1) {
      throw new Error("Restore child received an invalid publish message.");
    }
    return { kind: "publish" };
  }
  if (value.kind !== "start" || !isRecord(value.start)) {
    throw new Error("Restore child received an invalid start message.");
  }
  const start = value.start;
  if (
    !isRecord(start.archive) ||
    !isNonEmptyString(start.archive.threadId) ||
    !isNonEmptyString(start.archive.relativePath) ||
    !isNonEmptyString(start.archive.digest) ||
    !isNonEmptyString(start.archivePath) ||
    !isNonEmptyString(start.databasePath) ||
    !isNonEmptyString(start.stagingPath) ||
    !isPositiveSafeInteger(start.maxPageCount)
  ) {
    throw new Error("Restore child received invalid start data.");
  }
  const archive = parseArchive(start.archive);
  return {
    kind: "start",
    start: {
      archive,
      archivePath: start.archivePath,
      databasePath: start.databasePath,
      maxPageCount: start.maxPageCount,
      stagingPath: start.stagingPath,
    },
  };
}

export function isRestoreChildMessage(
  value: unknown,
): value is RestoreChildMessage {
  if (!isRecord(value) || !isNonEmptyString(value.kind)) return false;
  if (value.kind === "progress" || value.kind === "prepared")
    return isProgress(value);
  if (value.kind === "published") {
    return (
      isCount(value.restoredRows) &&
      (value.cleanupWarning === undefined ||
        isNonEmptyString(value.cleanupWarning))
    );
  }
  return (
    value.kind === "failed" &&
    isNonEmptyString(value.message) &&
    (value.code === null || isNonEmptyString(value.code))
  );
}
