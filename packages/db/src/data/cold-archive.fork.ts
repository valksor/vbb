import type { ThreadEventType } from "@bb/domain";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  lte,
  max,
  min,
  ne,
  notExists,
  notInArray,
  or,
  sql,
  sum,
} from "drizzle-orm";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import {
  coldArchiveObsoleteFiles,
  coldThreadArchives,
  events,
  queuedThreadMessages,
  retainedEventOutputs,
  threads,
} from "../schema.js";

export type ColdArchiveRow = typeof coldThreadArchives.$inferSelect;
export type ColdArchiveState = ColdArchiveRow["state"];
export type ColdArchiveObsoleteFileRow =
  typeof coldArchiveObsoleteFiles.$inferSelect;
export type ColdStoredEventRow = typeof events.$inferSelect;

export interface ThreadArchiveMarkers {
  archivedAt: number | null;
  deletedAt: number | null;
}

export interface ColdArchiveMoveWrite {
  dataVersion: number;
  digest: string;
  firstSequence: number;
  formatVersion: number;
  lastSequence: number;
  maxLineBytes: number;
  now: number;
  relativePath: string;
  rowCount: number;
  threadId: string;
  uncompressedBytes: number;
}

export interface ColdArchiveMoveFailureWrite {
  category: string;
  moveAttempts: number;
  nextRetryAt: number;
  now: number;
  threadId: string;
}

export interface ColdMoveFailureRow {
  attempts: number;
  category: string | null;
  nextRetryAt: number | null;
  threadId: string;
}

export interface ColdArchiveByteTotals {
  moved: number | null;
  restored: number | null;
}

export interface ColdArchiveRestoreFailureWrite {
  category: string;
  kind: "retryable" | "permanent";
  nextRetryAt: number | null;
  now: number;
  threadId: string;
}

export interface ColdArchiveRestoreExpectation {
  dataVersion: number;
  digest: string;
  firstSequence: number;
  formatVersion: number;
  lastSequence: number;
  maxLineBytes?: number | null;
  relativePath: string;
  rowCount: number;
  threadId: string;
  uncompressedBytes: number;
}

export interface ColdArchiveRestoreClaim {
  changes: number;
  deleted: boolean;
}

export function getThreadColdMoveStatus(
  db: DbQueryConnection,
  threadId: string,
): (typeof threads.$inferSelect)["status"] | undefined {
  return db
    .select({ status: threads.status })
    .from(threads)
    .where(eq(threads.id, threadId))
    .get()?.status;
}

export function hasQueuedThreadMessage(
  db: DbQueryConnection,
  threadId: string,
): boolean {
  return (
    db
      .select({ id: queuedThreadMessages.id })
      .from(queuedThreadMessages)
      .where(eq(queuedThreadMessages.threadId, threadId))
      .limit(1)
      .get() !== undefined
  );
}

export function listColdStoredEventRows(
  db: DbQueryConnection,
  threadId: string,
  afterSequence: number | null,
  limit: number,
): ColdStoredEventRow[] {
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
    .limit(limit)
    .all();
}

export function getThreadEventSequenceMarkers(
  db: DbQueryConnection,
  threadId: string,
): { first: number | null; last: number | null; rows: number } | undefined {
  return db
    .select({
      first: min(events.sequence),
      last: max(events.sequence),
      rows: count(),
    })
    .from(events)
    .where(eq(events.threadId, threadId))
    .get();
}

export function listDueColdArchiveObsoleteFiles(
  db: DbQueryConnection,
  now: number,
  limit: number,
): ColdArchiveObsoleteFileRow[] {
  return db
    .select()
    .from(coldArchiveObsoleteFiles)
    .where(lte(coldArchiveObsoleteFiles.nextAttemptAt, now))
    .orderBy(
      asc(coldArchiveObsoleteFiles.nextAttemptAt),
      asc(coldArchiveObsoleteFiles.relativePath),
    )
    .limit(limit)
    .all();
}

export function deleteColdArchiveObsoleteFile(
  db: DbQueryConnection,
  relativePath: string,
): void {
  db.delete(coldArchiveObsoleteFiles)
    .where(eq(coldArchiveObsoleteFiles.relativePath, relativePath))
    .run();
}

export function getColdArchiveThreadIdByRelativePath(
  db: DbQueryConnection,
  relativePath: string,
): string | undefined {
  return db
    .select({ threadId: coldThreadArchives.threadId })
    .from(coldThreadArchives)
    .where(eq(coldThreadArchives.relativePath, relativePath))
    .get()?.threadId;
}

export function isColdArchivePathReferenced(
  db: DbQueryConnection,
  relativePath: string,
): boolean {
  return (
    db
      .select({ threadId: coldThreadArchives.threadId })
      .from(coldThreadArchives)
      .where(
        and(
          eq(coldThreadArchives.relativePath, relativePath),
          ne(coldThreadArchives.state, "hot"),
        ),
      )
      .get() !== undefined
  );
}

export function isColdArchiveObsoletePathRegistered(
  db: DbQueryConnection,
  relativePath: string,
): boolean {
  return (
    db
      .select({ relativePath: coldArchiveObsoleteFiles.relativePath })
      .from(coldArchiveObsoleteFiles)
      .where(eq(coldArchiveObsoleteFiles.relativePath, relativePath))
      .get() !== undefined
  );
}

export function recordColdArchiveObsoleteFileFailure(
  db: DbQueryConnection,
  input: {
    deleteAttempts: number;
    lastError: string;
    nextAttemptAt: number;
    relativePath: string;
  },
): void {
  db.update(coldArchiveObsoleteFiles)
    .set({
      deleteAttempts: input.deleteAttempts,
      lastError: input.lastError,
      nextAttemptAt: input.nextAttemptAt,
    })
    .where(eq(coldArchiveObsoleteFiles.relativePath, input.relativePath))
    .run();
}

export function getColdArchiveRow(
  db: DbQueryConnection,
  threadId: string,
): ColdArchiveRow | undefined {
  return db
    .select()
    .from(coldThreadArchives)
    .where(eq(coldThreadArchives.threadId, threadId))
    .get();
}

export function getColdArchiveState(
  db: DbQueryConnection,
  threadId: string,
): ColdArchiveState | undefined {
  return db
    .select({ state: coldThreadArchives.state })
    .from(coldThreadArchives)
    .where(eq(coldThreadArchives.threadId, threadId))
    .get()?.state;
}

export function getThreadArchiveMarkers(
  db: DbQueryConnection,
  threadId: string,
): ThreadArchiveMarkers | undefined {
  return db
    .select({
      archivedAt: threads.archivedAt,
      deletedAt: threads.deletedAt,
    })
    .from(threads)
    .where(eq(threads.id, threadId))
    .get();
}

export function writeColdArchiveMove(
  db: DbQueryConnection,
  input: ColdArchiveMoveWrite,
): void {
  db.insert(coldThreadArchives)
    .values({
      createdAt: input.now,
      dataVersion: input.dataVersion,
      digest: input.digest,
      firstSequence: input.firstSequence,
      formatVersion: input.formatVersion,
      lastSequence: input.lastSequence,
      maxLineBytes: input.maxLineBytes,
      movedBytes: input.uncompressedBytes,
      nextMoveAt: null,
      relativePath: input.relativePath,
      rowCount: input.rowCount,
      state: "cold",
      threadId: input.threadId,
      uncompressedBytes: input.uncompressedBytes,
      updatedAt: input.now,
    })
    .onConflictDoUpdate({
      set: {
        dataVersion: input.dataVersion,
        digest: input.digest,
        firstSequence: input.firstSequence,
        formatVersion: input.formatVersion,
        lastFailure: null,
        lastSequence: input.lastSequence,
        maxLineBytes: input.maxLineBytes,
        moveAttempts: 0,
        movedBytes: sql`${coldThreadArchives.movedBytes} + ${input.uncompressedBytes}`,
        nextMoveAt: null,
        nextRetryAt: null,
        relativePath: input.relativePath,
        rowCount: input.rowCount,
        state: "cold",
        uncompressedBytes: input.uncompressedBytes,
        updatedAt: input.now,
      },
      target: coldThreadArchives.threadId,
    })
    .run();
}

export function deleteHotEventsForColdMove(
  db: DbQueryConnection,
  threadId: string,
  retainedTypes: readonly ThreadEventType[],
): number {
  return db
    .delete(events)
    .where(
      and(
        eq(events.threadId, threadId),
        notInArray(events.type, [...retainedTypes]),
        notExists(
          db
            .select({ eventId: retainedEventOutputs.eventId })
            .from(retainedEventOutputs)
            .where(eq(retainedEventOutputs.eventId, events.id)),
        ),
      ),
    )
    .run().changes;
}

export function getColdArchiveMoveState(
  db: DbQueryConnection,
  threadId: string,
): { moveAttempts: number; state: ColdArchiveState } | undefined {
  return db
    .select({
      moveAttempts: coldThreadArchives.moveAttempts,
      state: coldThreadArchives.state,
    })
    .from(coldThreadArchives)
    .where(eq(coldThreadArchives.threadId, threadId))
    .get();
}

export function recordColdArchiveMoveFailure(
  db: DbQueryConnection,
  input: ColdArchiveMoveFailureWrite,
): void {
  const failure = {
    lastFailure: input.category,
    lastFailureKind: "retryable" as const,
    moveAttempts: input.moveAttempts,
    nextRetryAt: input.nextRetryAt,
    updatedAt: input.now,
  };
  db.insert(coldThreadArchives)
    .values({
      ...failure,
      createdAt: input.now,
      dataVersion: 0,
      digest: "",
      firstSequence: 0,
      formatVersion: 0,
      lastSequence: 0,
      rowCount: 0,
      state: "hot",
      threadId: input.threadId,
      uncompressedBytes: 0,
    })
    .onConflictDoUpdate({
      set: failure,
      target: coldThreadArchives.threadId,
    })
    .run();
}

export function getLastColdMoveFailure(
  db: DbQueryConnection,
): ColdMoveFailureRow | undefined {
  return db
    .select({
      attempts: coldThreadArchives.moveAttempts,
      category: coldThreadArchives.lastFailure,
      nextRetryAt: coldThreadArchives.nextRetryAt,
      threadId: coldThreadArchives.threadId,
    })
    .from(coldThreadArchives)
    .innerJoin(threads, eq(threads.id, coldThreadArchives.threadId))
    .where(
      and(
        eq(coldThreadArchives.state, "hot"),
        isNotNull(coldThreadArchives.lastFailure),
        isNotNull(threads.archivedAt),
        isNull(threads.deletedAt),
        isNull(threads.pinnedAt),
      ),
    )
    .orderBy(desc(coldThreadArchives.updatedAt))
    .limit(1)
    .get();
}

export function countColdThreadArchives(db: DbQueryConnection): number {
  return (
    db
      .select({ total: count() })
      .from(coldThreadArchives)
      .where(ne(coldThreadArchives.state, "hot"))
      .get()?.total ?? 0
  );
}

export function getColdArchiveByteTotals(
  db: DbQueryConnection,
): ColdArchiveByteTotals | undefined {
  return db
    .select({
      moved: sum(coldThreadArchives.movedBytes).mapWith(Number),
      restored: sum(coldThreadArchives.restoredBytes).mapWith(Number),
    })
    .from(coldThreadArchives)
    .get();
}

export function listLiveColdArchivePaths(
  db: DbQueryConnection,
): Array<{ relativePath: string | null }> {
  return db
    .select({ relativePath: coldThreadArchives.relativePath })
    .from(coldThreadArchives)
    .where(
      and(
        ne(coldThreadArchives.state, "hot"),
        isNotNull(coldThreadArchives.relativePath),
      ),
    )
    .all();
}

export function listObsoleteColdArchivePaths(
  db: DbQueryConnection,
): Array<{ relativePath: string }> {
  return db
    .select({ relativePath: coldArchiveObsoleteFiles.relativePath })
    .from(coldArchiveObsoleteFiles)
    .all();
}

export function isThreadDeleted(
  db: DbQueryConnection,
  threadId: string,
): boolean {
  const thread = db
    .select({ deletedAt: threads.deletedAt })
    .from(threads)
    .where(eq(threads.id, threadId))
    .get();
  return thread === undefined || thread.deletedAt !== null;
}

export function claimColdArchiveRestore(
  db: DbConnection,
  threadId: string,
  now: number,
): ColdArchiveRestoreClaim {
  return db.transaction(
    (tx) => {
      if (isThreadDeleted(tx, threadId)) {
        return { changes: 0, deleted: true };
      }
      const changes = tx
        .update(coldThreadArchives)
        .set({
          lastFailure: null,
          lastFailureKind: null,
          nextRetryAt: null,
          state: "restoring",
          updatedAt: now,
        })
        .where(
          and(
            eq(coldThreadArchives.threadId, threadId),
            or(
              eq(coldThreadArchives.state, "cold"),
              eq(coldThreadArchives.state, "failed"),
            ),
          ),
        )
        .run().changes;
      return { changes, deleted: false };
    },
    { behavior: "immediate" },
  );
}

export function recordColdArchiveRestoreFailure(
  db: DbQueryConnection,
  input: ColdArchiveRestoreFailureWrite,
): void {
  db.update(coldThreadArchives)
    .set({
      lastFailure: input.category,
      lastFailureKind: input.kind,
      nextRetryAt: input.nextRetryAt,
      state: "failed",
      updatedAt: input.now,
    })
    .where(eq(coldThreadArchives.threadId, input.threadId))
    .run();
}

export function failInterruptedColdArchiveRestores(
  db: DbQueryConnection,
  now: number,
): void {
  db.update(coldThreadArchives)
    .set({
      lastFailure: "interrupted",
      lastFailureKind: "retryable",
      nextRetryAt: now,
      state: "failed",
      updatedAt: now,
    })
    .where(eq(coldThreadArchives.state, "restoring"))
    .run();
}

const STAGED_EVENT_COLUMNS =
  "id, thread_id, environment_id, scope_kind, turn_id, provider_thread_id, sequence, type, item_id, item_kind, parent_tool_call_id, data, created_at";
const MAPPED_ENVIRONMENT =
  "CASE WHEN staged.environment_id IS NULL OR EXISTS (SELECT 1 FROM main.environments AS env WHERE env.id = staged.environment_id) THEN staged.environment_id ELSE NULL END";
const STAGED_ROWS = "cold_restore_stage.staged_events AS staged";
const COMPARED_ROW_DIFFERS = `(
  hot.thread_id IS NOT staged.thread_id
  OR hot.environment_id IS NOT ${MAPPED_ENVIRONMENT}
  OR hot.scope_kind IS NOT staged.scope_kind
  OR hot.turn_id IS NOT staged.turn_id
  OR hot.provider_thread_id IS NOT staged.provider_thread_id
  OR hot.sequence IS NOT staged.sequence
  OR hot.type IS NOT staged.type
  OR hot.item_id IS NOT staged.item_id
  OR hot.item_kind IS NOT staged.item_kind
  OR hot.parent_tool_call_id IS NOT staged.parent_tool_call_id
  OR hot.data IS NOT staged.data
  OR hot.created_at IS NOT staged.created_at
)`;

export function createColdRestoreStagingTable(db: DbConnection): void {
  db.$client.exec(
    `CREATE TABLE staged_events (
      id text PRIMARY KEY,
      thread_id text NOT NULL,
      environment_id text,
      scope_kind text NOT NULL,
      turn_id text,
      provider_thread_id text,
      sequence integer NOT NULL UNIQUE,
      type text NOT NULL,
      item_id text,
      item_kind text,
      parent_tool_call_id text,
      data text NOT NULL,
      created_at integer NOT NULL
    )`,
  );
}

export function createColdRestoreStagingWriter(db: DbConnection): {
  insert(row: ColdStoredEventRow): void;
} {
  const statement = db.$client.prepare(
    `INSERT INTO staged_events (${STAGED_EVENT_COLUMNS})
     VALUES (@id, @threadId, @environmentId, @scopeKind, @turnId, @providerThreadId, @sequence, @type, @itemId, @itemKind, @parentToolCallId, @data, @createdAt)`,
  );
  return {
    insert(row) {
      statement.run(row);
    },
  };
}

export function beginColdRestoreStaging(db: DbConnection): void {
  db.$client.exec("BEGIN");
}

export function commitColdRestoreStaging(db: DbConnection): void {
  db.$client.exec("COMMIT");
}

export function rollbackColdRestoreStaging(db: DbConnection): void {
  db.$client.exec("ROLLBACK");
}

export function attachColdRestoreStaging(
  db: DbConnection,
  stagingPath: string,
): void {
  db.$client
    .prepare("ATTACH DATABASE ? AS cold_restore_stage")
    .run(stagingPath);
}

export function detachColdRestoreStaging(db: DbConnection): void {
  db.$client.exec("DETACH DATABASE cold_restore_stage");
}

function descriptorMatches(
  archive: ColdArchiveRow,
  expected: ColdArchiveRestoreExpectation,
): boolean {
  return (
    archive.state === "restoring" &&
    archive.threadId === expected.threadId &&
    archive.formatVersion === expected.formatVersion &&
    archive.dataVersion === expected.dataVersion &&
    archive.digest === expected.digest &&
    archive.relativePath === expected.relativePath &&
    archive.rowCount === expected.rowCount &&
    archive.firstSequence === expected.firstSequence &&
    archive.lastSequence === expected.lastSequence &&
    archive.uncompressedBytes === expected.uncompressedBytes &&
    archive.maxLineBytes === (expected.maxLineBytes ?? null)
  );
}

export function publishColdRestoreArchive(
  db: DbQueryConnection,
  client: DbConnection["$client"],
  expected: ColdArchiveRestoreExpectation,
): void {
  const archive = db
    .select()
    .from(coldThreadArchives)
    .where(eq(coldThreadArchives.threadId, expected.threadId))
    .get();
  if (archive === undefined || !descriptorMatches(archive, expected)) {
    throw new Error("Cold restore claim changed before publication.");
  }
  const thread = db
    .select({ deletedAt: threads.deletedAt })
    .from(threads)
    .where(eq(threads.id, expected.threadId))
    .get();
  if (thread === undefined || thread.deletedAt !== null) {
    throw new Error("Cold restore thread was deleted.");
  }
  const extraHotRow = client
    .prepare(
      `SELECT 1 FROM main.events AS hot WHERE hot.thread_id = ? AND NOT EXISTS (SELECT 1 FROM ${STAGED_ROWS} WHERE staged.id = hot.id) LIMIT 1`,
    )
    .get(expected.threadId);
  if (extraHotRow !== undefined) {
    throw new Error("Cold archive conflicts with extra hot event history.");
  }
  const differingRow = client
    .prepare(
      `SELECT 1 FROM main.events AS hot JOIN ${STAGED_ROWS} ON staged.id = hot.id WHERE hot.thread_id = ? AND ${COMPARED_ROW_DIFFERS} LIMIT 1`,
    )
    .get(expected.threadId);
  if (differingRow !== undefined) {
    throw new Error("Cold archive conflicts with retained event history.");
  }
  const reused = client
    .prepare(
      `SELECT count(*) AS count FROM main.events AS hot WHERE hot.thread_id = ?`,
    )
    .get(expected.threadId) as { count: number };
  const inserted = client
    .prepare(
      `INSERT INTO main.events (${STAGED_EVENT_COLUMNS})
       SELECT staged.id, staged.thread_id, ${MAPPED_ENVIRONMENT}, staged.scope_kind, staged.turn_id, staged.provider_thread_id, staged.sequence, staged.type, staged.item_id, staged.item_kind, staged.parent_tool_call_id, staged.data, staged.created_at
       FROM ${STAGED_ROWS}
       WHERE NOT EXISTS (SELECT 1 FROM main.events AS hot WHERE hot.id = staged.id AND hot.thread_id = staged.thread_id)`,
    )
    .run();
  if (inserted.changes + reused.count !== expected.rowCount) {
    throw new Error("Cold restore staging row count does not match archive.");
  }
  db.update(coldThreadArchives)
    .set({
      state: "hot",
      relativePath: null,
      lastFailure: null,
      lastFailureKind: null,
      nextRetryAt: null,
      lastHistoryAccessAt: Date.now(),
      restoredBytes: archive.restoredBytes + archive.uncompressedBytes,
      updatedAt: Date.now(),
    })
    .where(eq(coldThreadArchives.threadId, expected.threadId))
    .run();
}
