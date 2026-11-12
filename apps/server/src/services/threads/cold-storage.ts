import {
  coldArchiveObsoleteFiles,
  coldThreadArchives,
  events,
  getActivePendingInteractionForThread,
  getColdStoragePolicy,
  getThreadEventRewriteGeneration,
  isColdMoveCandidate,
  listOpenBackgroundTaskItemRowsForThread,
  queuedThreadMessages,
  recordColdHistoryAccess,
  retainedEventOutputs,
  threads,
  type DbConnection,
  type DbQueryConnection,
  type ThreadHistoryNotHotError,
} from "@bb/db";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, rmdirSync, rmSync } from "node:fs";
import {
  chmod,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
} from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import {
  and,
  asc,
  count,
  eq,
  gt,
  lte,
  max,
  min,
  ne,
  notExists,
  notInArray,
  sql,
} from "drizzle-orm";
import type { ThreadEventType, ThreadStatus } from "@bb/domain";
import { ApiError } from "../../errors.js";
import { invalidateColdStorageStatus } from "./cold-storage-status-cache.fork.js";
import {
  COLD_ARCHIVE_FORMAT_VERSION,
  COLD_EVENT_DATA_FORMAT_VERSION,
  encodeColdArchiveHeader,
  encodeColdStoredEvent,
  eventFingerprint,
  readColdArchive,
  validateColdStoredEvent,
  type ColdStoredEvent,
} from "./cold-storage-format.js";
import {
  assertColdParentContained,
  assertColdParentContainedSync,
  createColdStorageRestoreCoordinator,
  resolveColdArchivePath,
  restoreFailureFromRow,
  type ColdRestoreState,
  type RestoreFailureCategory,
} from "./cold-storage-restore.js";

const COLD_ARCHIVE_DIRECTORY = "cold-history";
const COLD_ARCHIVE_PAGE_SIZE = 128;
const OBSOLETE_FILE_BATCH_SIZE = 32;
const OBSOLETE_FILE_RETRY_BASE_MS = 60_000;
const OBSOLETE_FILE_RETRY_MAX_MS = 60 * 60_000;
const HOT_RETAINED_EVENT_TYPES = [
  "thread/identity",
  "thread/extensionState/updated",
  "client/turn/requested",
  "client/thread/start",
  "client/turn/start",
] as const satisfies readonly ThreadEventType[];

const SETTLED_THREAD_STATUSES: ReadonlySet<ThreadStatus> = new Set([
  "idle",
  "error",
]);

export type ColdMoveStage = "row-written" | "published" | "verified";

export type ColdMoveOutcome =
  | {
      status: "moved";
      compressedBytes: number;
      movedRows: number;
      uncompressedBytes: number;
    }
  | { status: "busy" }
  | { status: "thread-unavailable" }
  | { status: "yielded" };

export interface ColdObsoleteFilePass {
  deleted: number;
  failed: number;
  skippedForLease: boolean;
}

interface CreateColdStorageServiceArgs {
  dataDir: string;
  databasePath: string;
  db: DbConnection;
  logger: {
    debug?(data: object, message: string): void;
    warn(data: object, message: string): void;
  };
  notifyHistoryRewritten: (threadId: string) => void;
  now?: () => number;
  onMoveStage?: (stage: ColdMoveStage, threadId: string) => void | Promise<void>;
}

interface ActiveColdMove {
  controller: AbortController;
  finished: Promise<void>;
}

function obsoleteFileRetryDelayMs(attempts: number): number {
  return Math.min(
    OBSOLETE_FILE_RETRY_MAX_MS,
    OBSOLETE_FILE_RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 16),
  );
}

function isThreadSettledForColdMove(
  db: DbQueryConnection,
  threadId: string,
): boolean {
  const thread = db
    .select({ status: threads.status })
    .from(threads)
    .where(eq(threads.id, threadId))
    .get();
  if (thread === undefined || !SETTLED_THREAD_STATUSES.has(thread.status)) {
    return false;
  }
  if (getActivePendingInteractionForThread(db, threadId) !== null) {
    return false;
  }
  const queuedMessage = db
    .select({ id: queuedThreadMessages.id })
    .from(queuedThreadMessages)
    .where(eq(queuedThreadMessages.threadId, threadId))
    .limit(1)
    .get();
  if (queuedMessage !== undefined) {
    return false;
  }
  return listOpenBackgroundTaskItemRowsForThread(db, { threadId }).length === 0;
}

export function firstErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== "object" || current === null) return undefined;
    if ("code" in current && typeof current.code === "string") {
      return current.code;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

function isMoveStillEligible(
  db: DbQueryConnection,
  threadId: string,
  now: number,
): boolean {
  const policy = getColdStoragePolicy(db);
  if (!policy.enabled || policy.moveAfterDays === null) return false;
  return isColdMoveCandidate(db, threadId, {
    moveAfterDays: policy.moveAfterDays,
    now,
    respectBackoff: false,
  });
}

export interface ColdMoveOptions {
  requireEligibility?: boolean;
}

class ColdMoveYielded extends Error {
  constructor() {
    super("Cold move yielded to an event append.");
  }
}

function throwIfYielded(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new ColdMoveYielded();
  }
}

interface EventSnapshot {
  fingerprint: ReturnType<typeof createHash>;
  firstSequence: number | null;
  lastSequence: number | null;
  maxLineBytes: number;
  rowCount: number;
}

interface ArchivedHistory {
  digest: string;
  eventFingerprint: string;
  firstSequence: number;
  lastSequence: number;
  maxLineBytes: number;
  publication: { absolutePath: string; relativePath: string };
  rowCount: number;
  uncompressedBytes: number;
}

function createEventSnapshot(): EventSnapshot {
  return {
    fingerprint: createHash("sha256"),
    firstSequence: null,
    lastSequence: null,
    maxLineBytes: 0,
    rowCount: 0,
  };
}

function recordEvent(
  snapshot: EventSnapshot,
  row: ColdStoredEvent,
  lineBytes?: number,
): void {
  snapshot.fingerprint.update(eventFingerprint(row)).update("\n");
  snapshot.firstSequence ??= row.sequence;
  snapshot.lastSequence = row.sequence;
  if (lineBytes !== undefined) {
    snapshot.maxLineBytes = Math.max(snapshot.maxLineBytes, lineBytes);
  }
  snapshot.rowCount += 1;
}

function completeEventSnapshot(snapshot: EventSnapshot): {
  eventFingerprint: string;
  firstSequence: number;
  lastSequence: number;
  maxLineBytes: number;
  rowCount: number;
} {
  if (snapshot.firstSequence === null || snapshot.lastSequence === null) {
    throw new Error("Cold storage requires at least one stored event.");
  }
  return {
    eventFingerprint: snapshot.fingerprint.digest("hex"),
    firstSequence: snapshot.firstSequence,
    lastSequence: snapshot.lastSequence,
    maxLineBytes: snapshot.maxLineBytes,
    rowCount: snapshot.rowCount,
  };
}

function readEventPage(
  db: DbQueryConnection,
  threadId: string,
  afterSequence: number | null,
): ColdStoredEvent[] {
  return db
    .select()
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        afterSequence === null ? undefined : gt(events.sequence, afterSequence),
      ),
    )
    .orderBy(events.sequence)
    .limit(COLD_ARCHIVE_PAGE_SIZE)
    .all()
    .map((row) => validateColdStoredEvent(row, threadId));
}

function* iterateThreadEvents(
  db: DbQueryConnection,
  threadId: string,
): Generator<ColdStoredEvent> {
  let lastSequence: number | null = null;
  while (true) {
    const page = readEventPage(db, threadId, lastSequence);
    const tail = page.at(-1);
    if (tail === undefined) {
      return;
    }
    yield* page;
    lastSequence = tail.sequence;
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function obsoleteFileFailureLabel(error: unknown): string {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(code)
    ? code
    : "unknown";
}

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function isExpectedRmdirError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" ||
      error.code === "ENOTEMPTY" ||
      error.code === "EEXIST")
  );
}

async function syncPath(path: string): Promise<void> {
  const descriptor = await open(path, "r");
  try {
    await descriptor.sync();
  } finally {
    await descriptor.close();
  }
}

async function prepareArchivePublication(args: {
  dataDir: string;
  threadId: string;
}): Promise<{
  root: string;
  temporaryPath: string;
  threadDirectory: string;
}> {
  const root = resolve(args.dataDir, COLD_ARCHIVE_DIRECTORY);
  const threadDirectory = join(root, args.threadId);
  await mkdir(threadDirectory, { mode: 0o700, recursive: true });
  await chmod(root, 0o700);
  await chmod(threadDirectory, 0o700);
  return {
    root,
    temporaryPath: join(threadDirectory, `.${randomUUID()}.partial`),
    threadDirectory,
  };
}

async function publishArchive(args: {
  dataDir: string;
  digest: string;
  root: string;
  temporaryPath: string;
  threadDirectory: string;
}): Promise<{ absolutePath: string; relativePath: string }> {
  const absolutePath = join(
    args.threadDirectory,
    `${args.digest}-${randomUUID()}.jsonl.gz`,
  );
  try {
    await syncPath(args.temporaryPath);
    await rename(args.temporaryPath, absolutePath);
    await syncPath(args.threadDirectory);
    await syncPath(args.root);
    await syncPath(args.dataDir);
    return {
      absolutePath,
      relativePath: relative(args.dataDir, absolutePath),
    };
  } catch (error) {
    try {
      await rm(args.temporaryPath, { force: true });
    } catch (cleanupError) {
      if (error instanceof Error && error.cause === undefined) {
        Object.defineProperty(error, "cause", {
          configurable: true,
          value: cleanupError,
        });
      }
    }
    throw error;
  }
}

async function writeArchive(args: {
  dataDir: string;
  db: DbQueryConnection;
  onRowWritten: () => void | Promise<void>;
  signal: AbortSignal;
  threadId: string;
}): Promise<ArchivedHistory> {
  const target = await prepareArchivePublication(args);
  const plaintext = createHash("sha256");
  const snapshot = createEventSnapshot();
  let uncompressedBytes = 0;
  const writeChunk = (value: string): Buffer => {
    const chunk = Buffer.from(value);
    plaintext.update(chunk);
    uncompressedBytes += chunk.length;
    return chunk;
  };
  async function* chunks(): AsyncGenerator<Buffer> {
    const header = writeChunk(encodeColdArchiveHeader(args.threadId));
    snapshot.maxLineBytes = header.length;
    yield header;
    for (const row of iterateThreadEvents(args.db, args.threadId)) {
      throwIfYielded(args.signal);
      const line = writeChunk(encodeColdStoredEvent(row));
      recordEvent(snapshot, row, line.length);
      yield line;
      await args.onRowWritten();
    }
    if (snapshot.rowCount === 0) {
      throw new Error("Cold storage requires at least one stored event.");
    }
  }
  try {
    await pipeline(
      Readable.from(chunks()),
      createGzip(),
      createWriteStream(target.temporaryPath, { flags: "wx", mode: 0o600 }),
    );
    const digest = plaintext.digest("hex");
    const completed = completeEventSnapshot(snapshot);
    const publication = await publishArchive({
      dataDir: args.dataDir,
      digest,
      root: target.root,
      temporaryPath: target.temporaryPath,
      threadDirectory: target.threadDirectory,
    });
    return { ...completed, digest, publication, uncompressedBytes };
  } catch (error) {
    try {
      await rm(target.temporaryPath, { force: true });
    } catch (cleanupError) {
      if (error instanceof Error && error.cause === undefined) {
        Object.defineProperty(error, "cause", {
          configurable: true,
          value: cleanupError,
        });
      }
    }
    throw error;
  }
}

async function verifyArchivePublication(args: {
  digest: string;
  eventFingerprint: string;
  firstSequence: number;
  lastSequence: number;
  maxLineBytes: number;
  path: string;
  rowCount: number;
  threadId: string;
  uncompressedBytes: number;
}): Promise<void> {
  const snapshot = createEventSnapshot();
  const verified = await readColdArchive({
    metadata: {
      dataVersion: COLD_EVENT_DATA_FORMAT_VERSION,
      digest: args.digest,
      firstSequence: args.firstSequence,
      formatVersion: COLD_ARCHIVE_FORMAT_VERSION,
      lastSequence: args.lastSequence,
      maxLineBytes: args.maxLineBytes,
      rowCount: args.rowCount,
      threadId: args.threadId,
      uncompressedBytes: args.uncompressedBytes,
    },
    path: args.path,
    sink: (row) => recordEvent(snapshot, row),
  });
  const consumed = completeEventSnapshot(snapshot);
  if (
    verified.eventFingerprint !== args.eventFingerprint ||
    consumed.eventFingerprint !== args.eventFingerprint ||
    consumed.firstSequence !== args.firstSequence ||
    consumed.lastSequence !== args.lastSequence ||
    verified.maxLineBytes !== args.maxLineBytes ||
    consumed.rowCount !== args.rowCount
  ) {
    throw new Error("Cold archive publication verification failed.");
  }
}

async function verifyThreadHistoryMatchesSnapshot(
  db: DbQueryConnection,
  threadId: string,
  expected: Pick<
    ArchivedHistory,
    "eventFingerprint" | "firstSequence" | "lastSequence" | "rowCount"
  >,
  signal: AbortSignal,
): Promise<void> {
  const snapshot = createEventSnapshot();
  let lastSequence: number | null = null;
  while (true) {
    throwIfYielded(signal);
    const page = readEventPage(db, threadId, lastSequence);
    const tail = page.at(-1);
    if (tail === undefined) {
      break;
    }
    for (const row of page) {
      recordEvent(snapshot, row);
    }
    lastSequence = tail.sequence;
    await yieldToEventLoop();
  }
  if (snapshot.rowCount === 0) {
    throw new ColdMoveYielded();
  }
  const actual = completeEventSnapshot(snapshot);
  if (
    actual.eventFingerprint !== expected.eventFingerprint ||
    actual.firstSequence !== expected.firstSequence ||
    actual.lastSequence !== expected.lastSequence ||
    actual.rowCount !== expected.rowCount
  ) {
    throw new ColdMoveYielded();
  }
}

function assertThreadHistoryMarkersUnchanged(
  db: DbQueryConnection,
  threadId: string,
  expected: Pick<ArchivedHistory, "firstSequence" | "lastSequence" | "rowCount"> & {
    generation: number;
  },
): void {
  const markers = db
    .select({
      first: min(events.sequence),
      last: max(events.sequence),
      rows: count(),
    })
    .from(events)
    .where(eq(events.threadId, threadId))
    .get();
  if (
    getThreadEventRewriteGeneration(threadId) !== expected.generation ||
    markers?.rows !== expected.rowCount ||
    markers.first !== expected.firstSequence ||
    markers.last !== expected.lastSequence
  ) {
    throw new ColdMoveYielded();
  }
}

export function createColdStorageService(args: CreateColdStorageServiceArgs) {
  const now = args.now ?? Date.now;
  const restore = createColdStorageRestoreCoordinator({
    dataDir: args.dataDir,
    databasePath: args.databasePath,
    db: args.db,
    logger: args.logger,
    notifyHistoryRewritten: args.notifyHistoryRewritten,
    now,
    onRestored: () => {
      invalidateColdStorageStatus(args.db);
      reclaimObsoleteFiles();
    },
  });

  const activeMoves = new Map<string, ActiveColdMove>();
  let heldLeases = 0;
  let disposed = false;

  function yieldMoveToAppend(threadId: string): void {
    activeMoves.get(threadId)?.controller.abort();
  }

  function acquireColdFileLease(): () => void {
    heldLeases += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      heldLeases -= 1;
    };
  }

  function removeContainedFileSync(absolutePath: string): void {
    try {
      assertColdParentContainedSync(args.dataDir, absolutePath);
    } catch (error) {
      if (isMissingPathError(error)) return;
      throw error;
    }
    rmSync(absolutePath, { force: true });
  }

  function removeEmptyDirectorySync(directory: string, threadId: string): void {
    try {
      rmdirSync(directory);
    } catch (error) {
      if (!isExpectedRmdirError(error)) {
        args.logger.warn(
          { err: error, threadId },
          "Cold archive thread directory could not be removed",
        );
      }
    }
  }

  function reclaimObsoleteFiles(): ColdObsoleteFilePass {
    const result = reclaimObsoleteFilesPass();
    if (result.deleted > 0) invalidateColdStorageStatus(args.db);
    return result;
  }

  function reclaimObsoleteFilesPass(): ColdObsoleteFilePass {
    const result: ColdObsoleteFilePass = {
      deleted: 0,
      failed: 0,
      skippedForLease: heldLeases > 0,
    };
    if (result.skippedForLease) {
      args.logger.warn(
        { leases: heldLeases },
        "Cold archive cleanup skipped while cold file leases are held",
      );
      return result;
    }
    const timestamp = now();
    const due = args.db
      .select()
      .from(coldArchiveObsoleteFiles)
      .where(lte(coldArchiveObsoleteFiles.nextAttemptAt, timestamp))
      .orderBy(
        asc(coldArchiveObsoleteFiles.nextAttemptAt),
        asc(coldArchiveObsoleteFiles.relativePath),
      )
      .limit(OBSOLETE_FILE_BATCH_SIZE)
      .all();
    for (const row of due) {
      const forgetRow = () =>
        args.db
          .delete(coldArchiveObsoleteFiles)
          .where(eq(coldArchiveObsoleteFiles.relativePath, row.relativePath))
          .run();
      try {
        const referenced = args.db
          .select({ threadId: coldThreadArchives.threadId })
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.relativePath, row.relativePath))
          .get();
        if (referenced !== undefined) {
          forgetRow();
          args.logger.warn(
            { relativePath: row.relativePath, threadId: row.threadId },
            "Cold archive file is registered as obsolete but a thread still references it; keeping the file",
          );
          continue;
        }
        const absolutePath = resolveColdArchivePath(
          args.dataDir,
          row.relativePath,
        );
        removeContainedFileSync(absolutePath);
        forgetRow();
        result.deleted += 1;
        if (!activeMoves.has(row.threadId)) {
          removeEmptyDirectorySync(dirname(absolutePath), row.threadId);
        }
      } catch (error) {
        result.failed += 1;
        const attempts = row.deleteAttempts + 1;
        try {
          args.db
            .update(coldArchiveObsoleteFiles)
            .set({
              deleteAttempts: attempts,
              lastError: obsoleteFileFailureLabel(error),
              nextAttemptAt: timestamp + obsoleteFileRetryDelayMs(attempts),
            })
            .where(eq(coldArchiveObsoleteFiles.relativePath, row.relativePath))
            .run();
        } catch (persistError) {
          args.logger.warn(
            { err: persistError, relativePath: row.relativePath },
            "Cold archive deletion failure could not be recorded",
          );
        }
        args.logger.warn(
          {
            attempts,
            err: error,
            relativePath: row.relativePath,
            threadId: row.threadId,
          },
          "Cold archive file deletion failed and will be retried",
        );
      }
    }
    return result;
  }

  async function moveThreadHistory(
    threadId: string,
    signal: AbortSignal,
    options: ColdMoveOptions,
  ): Promise<ColdMoveOutcome> {
    const existingArchive = args.db
      .select({ state: coldThreadArchives.state })
      .from(coldThreadArchives)
      .where(eq(coldThreadArchives.threadId, threadId))
      .get();
    if (existingArchive !== undefined && existingArchive.state !== "hot") {
      throw new Error(
        "Thread history already has an authoritative cold archive.",
      );
    }
    const generation = getThreadEventRewriteGeneration(threadId);
    const archived = await writeArchive({
      dataDir: args.dataDir,
      db: args.db,
      onRowWritten: () => args.onMoveStage?.("row-written", threadId),
      signal,
      threadId,
    });
    let committed = false;
    try {
      await args.onMoveStage?.("published", threadId);
      throwIfYielded(signal);
      const compressedBytes = (await stat(archived.publication.absolutePath))
        .size;
      await verifyArchivePublication({
        digest: archived.digest,
        eventFingerprint: archived.eventFingerprint,
        firstSequence: archived.firstSequence,
        lastSequence: archived.lastSequence,
        maxLineBytes: archived.maxLineBytes,
        path: archived.publication.absolutePath,
        rowCount: archived.rowCount,
        threadId,
        uncompressedBytes: archived.uncompressedBytes,
      });
      await verifyThreadHistoryMatchesSnapshot(
        args.db,
        threadId,
        archived,
        signal,
      );
      await args.onMoveStage?.("verified", threadId);
      throwIfYielded(signal);
      const timestamp = now();
      const movedRows = args.db.transaction(
        (tx) => {
          const liveThread = tx
            .select({
              archivedAt: threads.archivedAt,
              deletedAt: threads.deletedAt,
            })
            .from(threads)
            .where(eq(threads.id, threadId))
            .get();
          if (
            liveThread === undefined ||
            liveThread.deletedAt !== null ||
            liveThread.archivedAt === null ||
            !isThreadSettledForColdMove(tx, threadId) ||
            (options.requireEligibility === true &&
              !isMoveStillEligible(tx, threadId, timestamp))
          ) {
            throw new ColdMoveYielded();
          }
          const committedArchive = tx
            .select({ state: coldThreadArchives.state })
            .from(coldThreadArchives)
            .where(eq(coldThreadArchives.threadId, threadId))
            .get();
          if (
            committedArchive !== undefined &&
            committedArchive.state !== "hot"
          ) {
            throw new Error(
              "Thread history acquired an authoritative cold archive.",
            );
          }
          assertThreadHistoryMarkersUnchanged(tx, threadId, {
            ...archived,
            generation,
          });
          tx.insert(coldThreadArchives)
            .values({
              createdAt: timestamp,
              dataVersion: COLD_EVENT_DATA_FORMAT_VERSION,
              digest: archived.digest,
              firstSequence: archived.firstSequence,
              formatVersion: COLD_ARCHIVE_FORMAT_VERSION,
              lastSequence: archived.lastSequence,
              maxLineBytes: archived.maxLineBytes,
              movedBytes: archived.uncompressedBytes,
              nextMoveAt: null,
              relativePath: archived.publication.relativePath,
              rowCount: archived.rowCount,
              state: "cold",
              threadId,
              uncompressedBytes: archived.uncompressedBytes,
              updatedAt: timestamp,
            })
            .onConflictDoUpdate({
              set: {
                dataVersion: COLD_EVENT_DATA_FORMAT_VERSION,
                digest: archived.digest,
                firstSequence: archived.firstSequence,
                formatVersion: COLD_ARCHIVE_FORMAT_VERSION,
                lastFailure: null,
                lastSequence: archived.lastSequence,
                maxLineBytes: archived.maxLineBytes,
                moveAttempts: 0,
                movedBytes: sql`${coldThreadArchives.movedBytes} + ${archived.uncompressedBytes}`,
                nextMoveAt: null,
                nextRetryAt: null,
                relativePath: archived.publication.relativePath,
                rowCount: archived.rowCount,
                state: "cold",
                uncompressedBytes: archived.uncompressedBytes,
                updatedAt: timestamp,
              },
              target: coldThreadArchives.threadId,
            })
            .run();
          return tx
            .delete(events)
            .where(
              and(
                eq(events.threadId, threadId),
                notInArray(events.type, [...HOT_RETAINED_EVENT_TYPES]),
                notExists(
                  tx
                    .select({ eventId: retainedEventOutputs.eventId })
                    .from(retainedEventOutputs)
                    .where(eq(retainedEventOutputs.eventId, events.id)),
                ),
              ),
            )
            .run().changes;
        },
        { behavior: "immediate" },
      );
      committed = true;
      invalidateColdStorageStatus(args.db);
      return {
        status: "moved",
        compressedBytes,
        movedRows,
        uncompressedBytes: archived.uncompressedBytes,
      };
    } catch (error) {
      if (!committed) {
        const reference = args.db
          .select({ threadId: coldThreadArchives.threadId })
          .from(coldThreadArchives)
          .where(
            eq(
              coldThreadArchives.relativePath,
              archived.publication.relativePath,
            ),
          )
          .get();
        if (reference === undefined) {
          try {
            await rm(archived.publication.absolutePath, { force: true });
          } catch (cleanupError) {
            if (error instanceof Error && error.cause === undefined) {
              Object.defineProperty(error, "cause", {
                configurable: true,
                value: cleanupError,
              });
            }
          }
        }
      }
      throw error;
    }
  }

  async function archiveThread(
    threadId: string,
    options: ColdMoveOptions = {},
  ): Promise<ColdMoveOutcome> {
    if (disposed || activeMoves.has(threadId)) {
      return { status: "busy" };
    }
    const liveThread = args.db
      .select({ archivedAt: threads.archivedAt, deletedAt: threads.deletedAt })
      .from(threads)
      .where(eq(threads.id, threadId))
      .get();
    if (liveThread === undefined || liveThread.deletedAt !== null) {
      return { status: "thread-unavailable" };
    }
    if (
      liveThread.archivedAt === null ||
      !isThreadSettledForColdMove(args.db, threadId) ||
      (options.requireEligibility === true &&
        !isMoveStillEligible(args.db, threadId, now()))
    ) {
      return { status: "yielded" };
    }
    const controller = new AbortController();
    let finish: (() => void) | undefined;
    activeMoves.set(threadId, {
      controller,
      finished: new Promise<void>((resolve) => {
        finish = resolve;
      }),
    });
    try {
      const outcome = await moveThreadHistory(
        threadId,
        controller.signal,
        options,
      );
      try {
        reclaimObsoleteFiles();
      } catch (error) {
        args.logger.warn(
          { err: error, threadId },
          "Cold archive cleanup after a move failed",
        );
      }
      return outcome;
    } catch (error) {
      if (error instanceof ColdMoveYielded) {
        return { status: "yielded" };
      }
      throw error;
    } finally {
      activeMoves.delete(threadId);
      finish?.();
    }
  }

  async function prepareThreadDeletion(threadId: string): Promise<void> {
    const move = activeMoves.get(threadId);
    if (move !== undefined) {
      move.controller.abort();
      await move.finished;
    }
    await restore.cancel(threadId);
  }

  async function dispose(): Promise<void> {
    disposed = true;
    const moves = [...activeMoves.values()];
    for (const move of moves) move.controller.abort();
    await Promise.allSettled(moves.map((move) => move.finished));
    await restore.dispose();
  }

  function recordHistoryAccess(threadId: string): void {
    try {
      recordColdHistoryAccess(args.db, threadId, now());
    } catch (error) {
      const code = firstErrorCode(error);
      if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
        args.logger.debug?.(
          { err: error, threadId },
          "Cold history access time was not recorded because the database was busy",
        );
        return;
      }
      throw error;
    }
  }

  function requestForAppend(threadId: string): ColdRestoreState {
    yieldMoveToAppend(threadId);
    return restore.request(threadId);
  }

  async function waitForAppend(
    threadId: string,
    signal?: AbortSignal,
  ): Promise<ColdRestoreState> {
    yieldMoveToAppend(threadId);
    const state = await restore.waitForHistory(threadId, signal);
    yieldMoveToAppend(threadId);
    return state;
  }

  async function recoverInterruptedMoves(): Promise<void> {
    const root = resolve(args.dataDir, COLD_ARCHIVE_DIRECTORY);
    let threadDirectories;
    try {
      threadDirectories = await readdir(root, { withFileTypes: true });
    } catch (error) {
      if (!isMissingPathError(error)) {
        args.logger.warn(
          { err: error },
          "Cold move recovery could not list the cold history directory",
        );
      }
      return;
    }
    const isKept = (relativePath: string): boolean =>
      args.db
        .select({ threadId: coldThreadArchives.threadId })
        .from(coldThreadArchives)
        .where(
          and(
            eq(coldThreadArchives.relativePath, relativePath),
            ne(coldThreadArchives.state, "hot"),
          ),
        )
        .get() !== undefined ||
      args.db
        .select({ relativePath: coldArchiveObsoleteFiles.relativePath })
        .from(coldArchiveObsoleteFiles)
        .where(eq(coldArchiveObsoleteFiles.relativePath, relativePath))
        .get() !== undefined;
    for (const entry of threadDirectories) {
      if (!entry.isDirectory() || activeMoves.has(entry.name)) continue;
      const directory = join(root, entry.name);
      let files;
      try {
        await assertColdParentContained(args.dataDir, join(directory, ".probe"));
        files = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        args.logger.warn(
          { err: error, threadId: entry.name },
          "Cold move recovery could not list a thread directory",
        );
        continue;
      }
      for (const file of files) {
        if (
          !file.isFile() ||
          !(file.name.endsWith(".partial") || file.name.endsWith(".jsonl.gz")) ||
          isKept(relative(args.dataDir, join(directory, file.name)))
        ) {
          continue;
        }
        try {
          await rm(join(directory, file.name), { force: true });
        } catch (error) {
          args.logger.warn(
            { err: error, threadId: entry.name },
            "Cold move recovery could not remove an unreferenced file",
          );
        }
      }
      try {
        if ((await readdir(directory)).length === 0) await rmdir(directory);
      } catch (error) {
        if (!isMissingPathError(error)) {
          args.logger.warn(
            { err: error, threadId: entry.name },
            "Cold move recovery could not remove an empty thread directory",
          );
        }
      }
    }
  }

  return {
    ...restore,
    acquireColdFileLease,
    archiveThread,
    dispose,
    prepareThreadDeletion,
    reclaimObsoleteFiles,
    recordHistoryAccess,
    recoverInterruptedMoves,
    requestForAppend,
    waitForAppend,
    yieldMoveToAppend,
  };
}

export type ColdStorageService = ReturnType<typeof createColdStorageService>;

export function threadDeletedError(): ApiError {
  return new ApiError(404, "thread_not_found", "Thread not found");
}

export type ThreadHistoryNotReadyState = Exclude<
  ColdRestoreState,
  { state: "ready" }
>;

function permanentFailureMessage(category: RestoreFailureCategory): string {
  switch (category) {
    case "archive_missing":
      return "The stored history file is missing and the history cannot be restored.";
    case "conflict":
      return "The stored history conflicts with rows already in the database. The archive is kept.";
    default:
      return "The stored history could not be verified. The archive is kept.";
  }
}

function retryableFailureMessage(
  category: RestoreFailureCategory,
  retryAfterSeconds: number,
): string {
  if (category !== "insufficient_space") {
    return "History restoration failed. The history remains stored; retry this request later.";
  }
  if (retryAfterSeconds === 0) {
    return "History restoration failed because the disk is full. The history remains stored. Free disk space, then retry this request.";
  }
  return `History restoration failed because the disk is full. The history remains stored. Retry this request after ${retryAfterSeconds} seconds, or sooner once disk space is freed.`;
}

function restoringError(
  threadId: string,
  processedRows: number,
  totalRows: number,
): ApiError {
  return new ApiError(
    503,
    "restore_in_progress",
    "Thread history restoration is in progress; retry this request.",
    {
      details: { processedRows, state: "restoring", threadId, totalRows },
      retryable: true,
    },
  );
}

export function historyNotReadyError(
  restore: ThreadHistoryNotReadyState,
  nowMs: number = Date.now(),
): ApiError {
  switch (restore.state) {
    case "deleted":
      return threadDeletedError();
    case "busy":
      return new ApiError(
        503,
        "restore_busy",
        restore.reason === "unavailable"
          ? "History restoration is temporarily unavailable; retry this request shortly."
          : "Another thread's history is being restored; retry this request shortly.",
        {
          details: {
            reason: restore.reason,
            state: "busy",
            threadId: restore.threadId,
          },
          retryable: true,
        },
      );
    case "failed": {
      const details = {
        category: restore.category,
        state: "failed",
        threadId: restore.threadId,
      };
      if (restore.kind === "permanent") {
        return new ApiError(
          409,
          "history_unavailable",
          permanentFailureMessage(restore.category),
          { details, retryable: false },
        );
      }
      const retryAfterSeconds =
        restore.nextRetryAt === null
          ? 0
          : Math.max(0, Math.ceil((restore.nextRetryAt - nowMs) / 1000));
      return new ApiError(
        503,
        "restore_failed",
        retryableFailureMessage(restore.category, retryAfterSeconds),
        { details: { ...details, retryAfterSeconds }, retryable: true },
      );
    }
    case "cold":
      return new ApiError(
        503,
        "history_not_loaded",
        "The thread's history is not loaded; retry this request.",
        {
          details: { state: "cold", threadId: restore.threadId },
          retryable: true,
        },
      );
    case "restoring":
      return restoringError(
        restore.threadId,
        restore.processedRows,
        restore.totalRows,
      );
  }
}

export function threadHistoryNotHotApiError(
  db: DbQueryConnection,
  error: ThreadHistoryNotHotError,
  nowMs?: number,
): ApiError {
  const archive = db
    .select()
    .from(coldThreadArchives)
    .where(eq(coldThreadArchives.threadId, error.threadId))
    .get();
  if (archive?.state === "failed") {
    return historyNotReadyError(
      {
        ...restoreFailureFromRow(archive),
        state: "failed",
        threadId: error.threadId,
      },
      nowMs,
    );
  }
  if (archive?.state === "restoring") {
    return restoringError(error.threadId, 0, archive.rowCount);
  }
  return historyNotReadyError({ state: "cold", threadId: error.threadId });
}

export function throwUnlessHistoryReady(restore: ColdRestoreState): void {
  if (restore.state !== "ready") throw historyNotReadyError(restore);
}

export function requireThreadHistoryReady(
  coldStorage: Pick<ColdStorageService, "recordHistoryAccess" | "request">,
  threadId: string,
): void {
  coldStorage.recordHistoryAccess(threadId);
  throwUnlessHistoryReady(coldStorage.request(threadId));
}
