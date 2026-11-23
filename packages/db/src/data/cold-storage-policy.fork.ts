import {
  COLD_STORAGE_DEFAULT_MOVE_AFTER_DAYS,
  isValidColdStorageMoveAfterDays,
} from "@bb/domain";
import { eq, sql } from "drizzle-orm";
import type { DbQueryConnection } from "../connection.js";
import { appSettingsValues, coldArchiveObsoleteFiles } from "../schema.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const POLICY_KEY = "coldStoragePolicy";
const RETURNED_BYTES_KEY = "coldStorageReturnedBytes";

export interface ColdStoragePolicy {
  enabled: boolean;
  moveAfterDays: number | null;
}

export const DEFAULT_COLD_STORAGE_POLICY: ColdStoragePolicy = {
  enabled: false,
  moveAfterDays: COLD_STORAGE_DEFAULT_MOVE_AFTER_DAYS,
};

function parsePolicy(text: string): ColdStoragePolicy {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("The stored cold storage policy is not valid JSON.");
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("enabled" in value) ||
    typeof value.enabled !== "boolean" ||
    !("moveAfterDays" in value) ||
    !isValidColdStorageMoveAfterDays(value.moveAfterDays)
  ) {
    throw new Error("The stored cold storage policy is malformed.");
  }
  return {
    enabled: value.enabled,
    moveAfterDays: value.moveAfterDays as number | null,
  };
}

export function getColdStoragePolicy(db: DbQueryConnection): ColdStoragePolicy {
  const row = db
    .select({ value: appSettingsValues.value })
    .from(appSettingsValues)
    .where(eq(appSettingsValues.key, POLICY_KEY))
    .get();
  return row === undefined ? DEFAULT_COLD_STORAGE_POLICY : parsePolicy(row.value);
}

export function setColdStoragePolicy(
  db: DbQueryConnection,
  policy: ColdStoragePolicy,
  updatedAt: number,
): void {
  if (!isValidColdStorageMoveAfterDays(policy.moveAfterDays)) {
    throw new Error("The cold storage retention must be 1 to 3650 days or never.");
  }
  const value = JSON.stringify({
    enabled: policy.enabled,
    moveAfterDays: policy.moveAfterDays,
  });
  db.insert(appSettingsValues)
    .values({ key: POLICY_KEY, value, updatedAt })
    .onConflictDoUpdate({
      target: appSettingsValues.key,
      set: { value, updatedAt },
    })
    .run();
}

export function getColdStorageReturnedBytes(db: DbQueryConnection): number {
  const row = db
    .select({ value: appSettingsValues.value })
    .from(appSettingsValues)
    .where(eq(appSettingsValues.key, RETURNED_BYTES_KEY))
    .get();
  return row === undefined ? 0 : Number(row.value);
}

export function addColdStorageReturnedBytes(
  db: DbQueryConnection,
  bytes: number,
  updatedAt: number,
): void {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return;
  db.insert(appSettingsValues)
    .values({ key: RETURNED_BYTES_KEY, value: String(bytes), updatedAt })
    .onConflictDoUpdate({
      target: appSettingsValues.key,
      set: {
        value: sql`CAST(CAST(${appSettingsValues.value} AS INTEGER) + ${bytes} AS TEXT)`,
        updatedAt,
      },
    })
    .run();
}

export function coldStorageRetentionCutoff(
  now: number,
  moveAfterDays: number,
): number {
  return now - moveAfterDays * DAY_MS;
}

const HISTORY_ACCESS_MIN_INTERVAL_MS = 60_000;

export function recordColdHistoryAccess(
  db: DbQueryConnection,
  threadId: string,
  now: number,
): void {
  const current = db.get<{ archiveState: string | null; lastAccess: number | null }>(
    sql`SELECT c.state AS archiveState, c.last_history_access_at AS lastAccess
        FROM threads t
        LEFT JOIN cold_thread_archives c ON c.thread_id = t.id
        WHERE t.id = ${threadId} AND t.archived_at IS NOT NULL
          AND t.deleted_at IS NULL`,
  );
  if (current === undefined) return;
  if (current.archiveState !== null && current.archiveState !== "hot") return;
  if (
    current.lastAccess !== null &&
    now - current.lastAccess <= HISTORY_ACCESS_MIN_INTERVAL_MS
  ) {
    return;
  }
  db.run(
    sql`INSERT INTO cold_thread_archives (
          thread_id, format_version, data_version, digest, state, row_count,
          first_sequence, last_sequence, uncompressed_bytes,
          last_history_access_at, created_at, updated_at)
        SELECT id, 0, 0, '', 'hot', 0, 0, 0, 0, ${now}, ${now}, ${now}
        FROM threads
        WHERE id = ${threadId} AND archived_at IS NOT NULL AND deleted_at IS NULL
        ON CONFLICT (thread_id) DO UPDATE SET
          last_history_access_at = excluded.last_history_access_at,
          updated_at = excluded.updated_at
        WHERE cold_thread_archives.state = 'hot'
          AND (cold_thread_archives.last_history_access_at IS NULL
            OR excluded.last_history_access_at
              - cold_thread_archives.last_history_access_at
              > ${HISTORY_ACCESS_MIN_INTERVAL_MS})`,
  );
}

export interface ColdMoveCandidateQuery {
  limit: number;
  moveAfterDays: number;
  now: number;
  respectBackoff: boolean;
}

function coldMoveCandidateConditions(query: ColdMoveCandidateQuery) {
  const cutoff = coldStorageRetentionCutoff(query.now, query.moveAfterDays);
  return sql`t.archived_at IS NOT NULL AND t.archived_at <= ${cutoff}
    AND t.deleted_at IS NULL AND t.pinned_at IS NULL
    AND t.status IN ('idle', 'error')
    AND (c.thread_id IS NULL OR (c.state = 'hot'
      AND COALESCE(c.last_history_access_at, 0) <= ${cutoff}
      ${query.respectBackoff ? sql`AND (c.next_retry_at IS NULL OR c.next_retry_at <= ${query.now})` : sql``}))
    AND NOT EXISTS (SELECT 1 FROM queued_thread_messages q WHERE q.thread_id = t.id)
    AND NOT EXISTS (SELECT 1 FROM pending_interactions p
      WHERE p.thread_id = t.id AND p.status IN ('pending', 'resolving'))
    AND NOT EXISTS (SELECT 1 FROM events s
      WHERE s.thread_id = t.id AND s.item_kind = 'backgroundTask'
        AND s.type IN ('item/started', 'item/backgroundTask/progress')
        AND s.item_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM events d
          WHERE d.thread_id = t.id AND d.item_kind = 'backgroundTask'
            AND d.item_id = s.item_id AND d.type = 'item/backgroundTask/completed'))
    AND EXISTS (SELECT 1 FROM events h WHERE h.thread_id = t.id)
    AND NOT EXISTS (SELECT 1 FROM events u
      WHERE u.thread_id = t.id AND u.type = 'thread/tokenUsage/updated'
        AND u.sequence > COALESCE((SELECT MAX(sc.last_sequence)
          FROM thread_spend_cursor sc WHERE sc.thread_id = t.id), 0))
    AND EXISTS (SELECT 1 FROM project_attachment_backfills b
      WHERE b.project_id = t.project_id AND b.phase = 'done')`;
}

export function listColdMoveCandidateThreadIds(
  db: DbQueryConnection,
  query: ColdMoveCandidateQuery,
): string[] {
  return db
    .all<{ threadId: string }>(
      sql`SELECT t.id AS threadId
          FROM threads t
          LEFT JOIN cold_thread_archives c ON c.thread_id = t.id
          WHERE ${coldMoveCandidateConditions(query)}
          ORDER BY t.archived_at, t.id
          LIMIT ${query.limit}`,
    )
    .map((row) => row.threadId);
}

export function countColdMoveCandidates(
  db: DbQueryConnection,
  query: Omit<ColdMoveCandidateQuery, "limit">,
): number {
  return (
    db.get<{ total: number }>(
      sql`SELECT COUNT(*) AS total
          FROM threads t
          LEFT JOIN cold_thread_archives c ON c.thread_id = t.id
          WHERE ${coldMoveCandidateConditions({ ...query, limit: 0 })}`,
    )?.total ?? 0
  );
}

export function isColdMoveCandidate(
  db: DbQueryConnection,
  threadId: string,
  query: Omit<ColdMoveCandidateQuery, "limit">,
): boolean {
  return (
    db.get<{ eligible: number }>(
      sql`SELECT 1 AS eligible
          FROM threads t
          LEFT JOIN cold_thread_archives c ON c.thread_id = t.id
          WHERE t.id = ${threadId}
            AND ${coldMoveCandidateConditions({ ...query, limit: 0 })}`,
    ) !== undefined
  );
}

export function clearColdMoveFailure(
  db: DbQueryConnection,
  threadId: string,
): void {
  db.run(
    sql`UPDATE cold_thread_archives
        SET last_failure = NULL, move_attempts = 0, next_retry_at = NULL
        WHERE thread_id = ${threadId} AND state = 'hot'
          AND (last_failure IS NOT NULL OR move_attempts <> 0
            OR next_retry_at IS NOT NULL)`,
  );
}

export function getLatestColdArchiveObsoleteFailure(
  db: DbQueryConnection,
): { attempts: number; nextAttemptAt: number; relativePath: string } | null {
  const row = db
    .select({
      attempts: coldArchiveObsoleteFiles.deleteAttempts,
      nextAttemptAt: coldArchiveObsoleteFiles.nextAttemptAt,
      relativePath: coldArchiveObsoleteFiles.relativePath,
    })
    .from(coldArchiveObsoleteFiles)
    .where(sql`${coldArchiveObsoleteFiles.deleteAttempts} > 0`)
    .orderBy(
      sql`${coldArchiveObsoleteFiles.deleteAttempts} DESC`,
      sql`${coldArchiveObsoleteFiles.nextAttemptAt} DESC`,
      sql`${coldArchiveObsoleteFiles.relativePath} ASC`,
    )
    .limit(1)
    .get();
  return row ?? null;
}
