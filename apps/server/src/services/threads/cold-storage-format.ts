import type { events } from "@bb/db";
import {
  threadEventItemSchema,
  threadEventScopeSchema,
  threadEventTypeSchema,
  type ThreadEventItemType,
} from "@bb/domain";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

export const COLD_ARCHIVE_FORMAT_VERSION = 2;
export const COLD_EVENT_DATA_FORMAT_VERSION = 1;

export type ColdStoredEvent = typeof events.$inferSelect;

export interface ColdArchiveMetadata {
  dataVersion: number;
  digest: string;
  firstSequence: number;
  formatVersion: number;
  lastSequence: number;
  maxLineBytes?: number | null;
  rowCount: number;
  threadId: string;
  uncompressedBytes: number;
}

export interface ColdArchiveSummary {
  digest: string;
  eventFingerprint: string;
  firstSequence: number;
  lastSequence: number;
  maxLineBytes: number;
  rowCount: number;
  uncompressedBytes: number;
}

const coldStoredEventFieldNames = new Set([
  "id",
  "threadId",
  "environmentId",
  "scopeKind",
  "turnId",
  "providerThreadId",
  "sequence",
  "type",
  "itemId",
  "itemKind",
  "parentToolCallId",
  "data",
  "createdAt",
]);
const threadEventItemTypeSet = new Set<string>(
  threadEventItemSchema.options.map((schema) => schema.shape.type.value),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isThreadEventItemType(value: unknown): value is ThreadEventItemType {
  return typeof value === "string" && threadEventItemTypeSet.has(value);
}

function parseJsonObject(
  value: string,
  message: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(message);
  }
  if (!isRecord(parsed)) {
    throw new Error(message);
  }
  return parsed;
}

export function eventFingerprint(row: ColdStoredEvent): string {
  return JSON.stringify([
    row.id,
    row.threadId,
    row.environmentId,
    row.scopeKind,
    row.turnId,
    row.providerThreadId,
    row.sequence,
    row.type,
    row.itemId,
    row.itemKind,
    row.parentToolCallId,
    row.data,
    row.createdAt,
  ]);
}

export function validateColdStoredEvent(
  value: unknown,
  expectedThreadId: string,
): ColdStoredEvent {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== coldStoredEventFieldNames.size ||
    Object.keys(value).some((key) => !coldStoredEventFieldNames.has(key))
  ) {
    throw new Error("Cold archive event row has unsupported fields.");
  }
  if (
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    typeof value.threadId !== "string" ||
    value.threadId !== expectedThreadId ||
    !isNullableString(value.environmentId) ||
    !isNullableString(value.providerThreadId) ||
    !isNullableString(value.itemId) ||
    !isNullableString(value.parentToolCallId) ||
    typeof value.data !== "string" ||
    !isSafeInteger(value.sequence) ||
    !isSafeInteger(value.createdAt)
  ) {
    throw new Error("Cold archive contains invalid stored event fields.");
  }
  if (value.itemKind !== null && !isThreadEventItemType(value.itemKind)) {
    throw new Error("Cold archive event has an invalid item kind.");
  }
  const type = threadEventTypeSchema.safeParse(value.type);
  if (!type.success) {
    throw new Error("Cold archive event has an invalid type.");
  }
  if (value.scopeKind !== "thread" && value.scopeKind !== "turn") {
    throw new Error("Cold archive event has an invalid scope kind.");
  }
  const turnId =
    value.scopeKind === "thread"
      ? null
      : typeof value.turnId === "string" && value.turnId.length > 0
        ? value.turnId
        : undefined;
  if (
    turnId === undefined ||
    (value.scopeKind === "thread" && value.turnId !== null)
  ) {
    throw new Error("Cold archive event has an invalid turn scope.");
  }
  if (
    !threadEventScopeSchema.safeParse(
      value.scopeKind === "thread"
        ? { kind: "thread" }
        : { kind: "turn", turnId },
    ).success
  ) {
    throw new Error("Cold archive event has an invalid scope.");
  }
  parseJsonObject(value.data, "Cold archive event data is not valid JSON.");
  return {
    createdAt: value.createdAt,
    data: value.data,
    environmentId: value.environmentId,
    id: value.id,
    itemId: value.itemId,
    itemKind: value.itemKind,
    parentToolCallId: value.parentToolCallId,
    providerThreadId: value.providerThreadId,
    scopeKind: value.scopeKind,
    sequence: value.sequence,
    threadId: value.threadId,
    turnId,
    type: type.data,
  };
}

export function validateColdArchiveMetadata(
  archive: ColdArchiveMetadata,
  expectedThreadId: string,
): void {
  if (
    archive.threadId !== expectedThreadId ||
    archive.formatVersion !== COLD_ARCHIVE_FORMAT_VERSION ||
    archive.dataVersion !== COLD_EVENT_DATA_FORMAT_VERSION ||
    !isSafeInteger(archive.rowCount) ||
    archive.rowCount < 1 ||
    !isSafeInteger(archive.firstSequence) ||
    !isSafeInteger(archive.lastSequence) ||
    archive.firstSequence > archive.lastSequence ||
    !isSafeInteger(archive.uncompressedBytes) ||
    archive.uncompressedBytes < 1 ||
    (archive.maxLineBytes !== undefined &&
      archive.maxLineBytes !== null &&
      (!isSafeInteger(archive.maxLineBytes) ||
        archive.maxLineBytes < 1 ||
        archive.maxLineBytes > archive.uncompressedBytes)) ||
    !/^[a-f0-9]{64}$/.test(archive.digest)
  ) {
    throw new Error("Cold archive metadata is invalid or unsupported.");
  }
}

function resolveMaxLineBytes(archive: ColdArchiveMetadata): number {
  return archive.maxLineBytes ?? archive.uncompressedBytes;
}

export function encodeColdArchiveHeader(threadId: string): string {
  return `${JSON.stringify({
    formatVersion: COLD_ARCHIVE_FORMAT_VERSION,
    dataVersion: COLD_EVENT_DATA_FORMAT_VERSION,
    threadId,
  })}\n`;
}

export function encodeColdStoredEvent(row: ColdStoredEvent): string {
  return `${JSON.stringify(row)}\n`;
}

function parseHeader(value: string, metadata: ColdArchiveMetadata): void {
  const header = parseJsonObject(
    value,
    "Cold archive has an unsupported format.",
  );
  if (
    Object.keys(header).length !== 3 ||
    !Object.hasOwn(header, "formatVersion") ||
    !Object.hasOwn(header, "dataVersion") ||
    !Object.hasOwn(header, "threadId") ||
    header.formatVersion !== COLD_ARCHIVE_FORMAT_VERSION ||
    header.formatVersion !== metadata.formatVersion ||
    header.dataVersion !== COLD_EVENT_DATA_FORMAT_VERSION ||
    header.dataVersion !== metadata.dataVersion ||
    header.threadId !== metadata.threadId
  ) {
    throw new Error("Cold archive has an unsupported format.");
  }
}

function parseColdArchiveLine(
  line: string,
  metadata: ColdArchiveMetadata,
): ColdStoredEvent {
  return validateColdStoredEvent(
    parseJsonObject(line, "Cold archive contains invalid event rows."),
    metadata.threadId,
  );
}

function createSummaryState() {
  return {
    fingerprint: createHash("sha256"),
    firstSequence: null as number | null,
    lastSequence: null as number | null,
    rowCount: 0,
  };
}

function recordSummaryRow(
  summary: ReturnType<typeof createSummaryState>,
  row: ColdStoredEvent,
): void {
  summary.fingerprint.update(eventFingerprint(row)).update("\n");
  summary.firstSequence ??= row.sequence;
  summary.lastSequence = row.sequence;
  summary.rowCount += 1;
}

function completeSummary(args: {
  bytes: number;
  digest: string;
  maxLineBytes: number;
  metadata: ColdArchiveMetadata;
  summary: ReturnType<typeof createSummaryState>;
}): ColdArchiveSummary {
  const { summary } = args;
  if (
    summary.rowCount !== args.metadata.rowCount ||
    summary.firstSequence !== args.metadata.firstSequence ||
    summary.lastSequence !== args.metadata.lastSequence ||
    args.bytes !== args.metadata.uncompressedBytes ||
    args.digest !== args.metadata.digest
  ) {
    throw new Error("Cold archive rows do not match its metadata.");
  }
  return {
    digest: args.digest,
    eventFingerprint: summary.fingerprint.digest("hex"),
    firstSequence: args.metadata.firstSequence,
    lastSequence: args.metadata.lastSequence,
    maxLineBytes: args.maxLineBytes,
    rowCount: args.metadata.rowCount,
    uncompressedBytes: args.bytes,
  };
}

async function consumeColdArchiveLines(args: {
  metadata: ColdArchiveMetadata;
  source: AsyncIterable<Buffer>;
  sink: (row: ColdStoredEvent) => Promise<void> | void;
}): Promise<ColdArchiveSummary> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const digest = createHash("sha256");
  const summary = createSummaryState();
  const maxLineBytes = resolveMaxLineBytes(args.metadata);
  let bytes = 0;
  let fragments: string[] = [];
  let fragmentBytes = 0;
  let header = true;
  let previousSequence: number | null = null;
  const consumeLine = async (
    value: string,
    lineBytes: number,
  ): Promise<void> => {
    if (lineBytes > maxLineBytes) {
      throw new Error("Cold archive line exceeds its recorded maximum size.");
    }
    if (header) {
      parseHeader(value, args.metadata);
      header = false;
      return;
    }
    const row = parseColdArchiveLine(value, args.metadata);
    if (previousSequence !== null && row.sequence <= previousSequence) {
      throw new Error("Cold archive contains unordered event sequences.");
    }
    previousSequence = row.sequence;
    recordSummaryRow(summary, row);
    await args.sink(row);
  };
  const appendFragment = (value: string): void => {
    if (value.length === 0) {
      return;
    }
    fragmentBytes += Buffer.byteLength(value);
    if (fragmentBytes > maxLineBytes) {
      throw new Error("Cold archive line exceeds its recorded maximum size.");
    }
    fragments.push(value);
  };
  const consumeText = async (text: string): Promise<void> => {
    let start = 0;
    while (true) {
      const newline = text.indexOf("\n", start);
      if (newline === -1) {
        appendFragment(text.slice(start));
        return;
      }
      const suffix = text.slice(start, newline);
      const lineBytes = fragmentBytes + Buffer.byteLength(suffix) + 1;
      const value =
        fragments.length === 0 ? suffix : `${fragments.join("")}${suffix}`;
      fragments = [];
      fragmentBytes = 0;
      await consumeLine(value, lineBytes);
      start = newline + 1;
    }
  };
  for await (const chunk of args.source) {
    digest.update(chunk);
    bytes += chunk.length;
    if (bytes > args.metadata.uncompressedBytes) {
      throw new Error("Cold archive size does not match its metadata.");
    }
    await consumeText(decoder.decode(chunk, { stream: true }));
  }
  await consumeText(decoder.decode());
  if (header || fragments.length !== 0) {
    throw new Error("Cold archive must end each line with LF.");
  }
  return completeSummary({
    bytes,
    digest: digest.digest("hex"),
    maxLineBytes,
    metadata: args.metadata,
    summary,
  });
}

export async function readColdArchive(args: {
  metadata: ColdArchiveMetadata;
  path: string;
  signal?: AbortSignal;
  sink: (row: ColdStoredEvent) => Promise<void> | void;
}): Promise<ColdArchiveSummary> {
  validateColdArchiveMetadata(args.metadata, args.metadata.threadId);
  let sinkFailure: unknown;
  let consumeFailure: unknown;
  try {
    return await pipeline(
      createReadStream(args.path),
      createGunzip(),
      async (source: AsyncIterable<Buffer>) => {
        try {
          return await consumeColdArchiveLines({
            metadata: args.metadata,
            sink: async (row) => {
              try {
                await args.sink(row);
              } catch (error) {
                sinkFailure = error;
                throw error;
              }
            },
            source,
          });
        } catch (error) {
          consumeFailure = error;
          throw error;
        }
      },
      { signal: args.signal },
    );
  } catch (error) {
    throw sinkFailure ?? consumeFailure ?? error;
  }
}
