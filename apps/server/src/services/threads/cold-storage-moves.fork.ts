import { stat } from "node:fs/promises";
import {
  addColdStorageReturnedBytes,
  coldArchiveObsoleteFiles,
  coldThreadArchives,
  countColdMoveCandidates,
  getColdStoragePolicy,
  getColdStorageReturnedBytes,
  getDatabaseAutoVacuumMode,
  getDatabaseFreelistStats,
  getLatestColdArchiveObsoleteFailure,
  listColdMoveCandidateThreadIds,
  setColdStoragePolicy,
  threads,
  type ColdStoragePolicy,
} from "@bb/db";
import type {
  ColdStorageMoveFailureCategory,
  ColdStorageSettingsUpdate,
  ColdStorageStatusResponse,
} from "@bb/server-contract";
import { and, count, desc, eq, isNotNull, isNull, ne, sum } from "drizzle-orm";
import type { ServerLogger } from "../../types.js";
import type { DbConnection } from "@bb/db";
import { firstErrorCode, type ColdStorageService } from "./cold-storage.js";
import { resolveColdArchivePath } from "./cold-storage-restore.js";
import {
  invalidateColdStorageStatus,
  readCachedColdStorageStatus,
} from "./cold-storage-status-cache.fork.js";

const MOVES_PER_RUN = 3;
const CANDIDATES_PER_RUN = 12;
const MOVE_RETRY_BASE_MS = 5 * 60_000;
const MOVE_RETRY_MAX_MS = 24 * 60 * 60_000;
const FILE_STAT_BATCH = 64;
const memoryBackoff = new Map<string, { attempts: number; until: number }>();

interface ColdMoveDeps {
  coldStorage: ColdStorageService;
  config: { dataDir: string };
  db: DbConnection;
  logger: ServerLogger;
}

export interface ColdMoveSweepResult {
  busy: number;
  failed: number;
  moved: number;
  skipped: "disabled" | "never" | "restore-active" | null;
  yielded: number;
}

export function moveRetryDelayMs(attempts: number): number {
  return Math.min(
    MOVE_RETRY_MAX_MS,
    MOVE_RETRY_BASE_MS * 2 ** Math.min(Math.max(attempts, 1) - 1, 16),
  );
}

function toMoveFailureCategory(
  value: string | null,
): ColdStorageMoveFailureCategory {
  switch (value) {
    case "database_error":
    case "insufficient_space":
    case "io_error":
      return value;
    default:
      return "unknown";
  }
}

export function classifyMoveFailure(
  error: unknown,
): ColdStorageMoveFailureCategory {
  const code = firstErrorCode(error);
  if (code === "ENOSPC" || code === "SQLITE_FULL") return "insufficient_space";
  if (typeof code !== "string") return "unknown";
  if (code.startsWith("SQLITE_")) return "database_error";
  return /^E[A-Z0-9_]+$/.test(code) ? "io_error" : "unknown";
}

function recordMoveFailure(
  deps: ColdMoveDeps,
  threadId: string,
  category: ColdStorageMoveFailureCategory,
  now: number,
): void {
  deps.db.transaction(
    (tx) => {
      const existing = tx
        .select({
          moveAttempts: coldThreadArchives.moveAttempts,
          state: coldThreadArchives.state,
        })
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, threadId))
        .get();
      if (existing !== undefined && existing.state !== "hot") return;
      const attempts = (existing?.moveAttempts ?? 0) + 1;
      const failure = {
        lastFailure: category,
        lastFailureKind: "retryable" as const,
        moveAttempts: attempts,
        nextRetryAt: now + moveRetryDelayMs(attempts),
        updatedAt: now,
      };
      tx.insert(coldThreadArchives)
        .values({
          ...failure,
          createdAt: now,
          dataVersion: 0,
          digest: "",
          firstSequence: 0,
          formatVersion: 0,
          lastSequence: 0,
          rowCount: 0,
          state: "hot",
          threadId,
          uncompressedBytes: 0,
        })
        .onConflictDoUpdate({
          set: failure,
          target: coldThreadArchives.threadId,
        })
        .run();
    },
    { behavior: "immediate" },
  );
}

export async function runColdStorageMoveSweep(
  deps: ColdMoveDeps & { reclaim: () => Promise<void> },
  now: number,
): Promise<ColdMoveSweepResult> {
  const result: ColdMoveSweepResult = {
    busy: 0,
    failed: 0,
    moved: 0,
    skipped: null,
    yielded: 0,
  };
  const policy = getColdStoragePolicy(deps.db);
  if (!policy.enabled) return { ...result, skipped: "disabled" };
  if (policy.moveAfterDays === null) return { ...result, skipped: "never" };
  if (deps.coldStorage.hasActiveRestore()) {
    return { ...result, skipped: "restore-active" };
  }
  const candidates = listColdMoveCandidateThreadIds(deps.db, {
    limit: CANDIDATES_PER_RUN,
    moveAfterDays: policy.moveAfterDays,
    now,
    respectBackoff: true,
  });
  for (const threadId of candidates) {
    if (result.moved + result.failed >= MOVES_PER_RUN) break;
    const held = memoryBackoff.get(threadId);
    if (held !== undefined && now < held.until) continue;
    if (deps.coldStorage.hasActiveRestore()) {
      result.skipped = "restore-active";
      break;
    }
    try {
      const outcome = await deps.coldStorage.archiveThread(threadId, {
        requireEligibility: true,
      });
      if (outcome.status === "moved") {
        result.moved += 1;
        memoryBackoff.delete(threadId);
      } else if (outcome.status === "busy") result.busy += 1;
      else result.yielded += 1;
    } catch (error) {
      result.failed += 1;
      const category = classifyMoveFailure(error);
      deps.logger.warn(
        { category, err: error, threadId },
        "Cold storage move failed and will be retried",
      );
      try {
        recordMoveFailure(deps, threadId, category, now);
        memoryBackoff.delete(threadId);
      } catch (recordError) {
        const attempts = (memoryBackoff.get(threadId)?.attempts ?? 0) + 1;
        memoryBackoff.set(threadId, {
          attempts,
          until: now + moveRetryDelayMs(attempts),
        });
        deps.logger.warn(
          { err: recordError, threadId },
          "Cold storage move failure could not be recorded; backing off in memory",
        );
      }
    }
  }
  invalidateColdStorageStatus(deps.db);
  if (result.moved > 0) await reclaimAfterMoves(deps);
  return result;
}

async function reclaimAfterMoves(
  deps: ColdMoveDeps & { reclaim: () => Promise<void> },
): Promise<void> {
  const client = deps.db.$client;
  if (getDatabaseAutoVacuumMode(client) !== "incremental") return;
  const before = getDatabaseFreelistStats(client).databaseBytes;
  await deps.reclaim();
  const after = getDatabaseFreelistStats(client).databaseBytes;
  addColdStorageReturnedBytes(deps.db, before - after, Date.now());
}

async function fileBytes(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return 0;
    }
    throw error;
  }
}

async function sumFileBytes(paths: readonly string[]): Promise<number> {
  let total = 0;
  for (let index = 0; index < paths.length; index += FILE_STAT_BATCH) {
    const sizes = await Promise.all(
      paths.slice(index, index + FILE_STAT_BATCH).map(fileBytes),
    );
    for (const size of sizes) total += size;
  }
  return total;
}

export function getColdStorageSettings(
  deps: Pick<ColdMoveDeps, "db">,
): ColdStoragePolicy {
  return getColdStoragePolicy(deps.db);
}

export function updateColdStorageSettings(
  deps: Pick<ColdMoveDeps, "db">,
  update: ColdStorageSettingsUpdate,
): ColdStoragePolicy {
  const next = deps.db.transaction(
    (tx) => {
      const current = getColdStoragePolicy(tx);
      const merged: ColdStoragePolicy = {
        enabled: update.enabled ?? current.enabled,
        moveAfterDays:
          update.moveAfterDays === undefined
            ? current.moveAfterDays
            : update.moveAfterDays,
      };
      setColdStoragePolicy(tx, merged, Date.now());
      return merged;
    },
    { behavior: "immediate" },
  );
  invalidateColdStorageStatus(deps.db);
  return next;
}

function readLastMoveFailure(db: DbConnection) {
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

export async function getColdStorageStatus(
  deps: ColdMoveDeps,
  now: number = Date.now(),
): Promise<ColdStorageStatusResponse> {
  const policy = getColdStoragePolicy(deps.db);
  const client = deps.db.$client;
  const eligibleCount =
    policy.moveAfterDays === null
      ? 0
      : countColdMoveCandidates(deps.db, {
          moveAfterDays: policy.moveAfterDays,
          now,
          respectBackoff: false,
        });
  const pendingMoveCount =
    policy.moveAfterDays === null || !policy.enabled
      ? 0
      : countColdMoveCandidates(deps.db, {
          moveAfterDays: policy.moveAfterDays,
          now,
          respectBackoff: true,
        });
  const coldThreadCount =
    deps.db
      .select({ total: count() })
      .from(coldThreadArchives)
      .where(ne(coldThreadArchives.state, "hot"))
      .get()?.total ?? 0;
  const totals = deps.db
    .select({
      moved: sum(coldThreadArchives.movedBytes).mapWith(Number),
      restored: sum(coldThreadArchives.restoredBytes).mapWith(Number),
    })
    .from(coldThreadArchives)
    .get();
  const failure = policy.enabled ? readLastMoveFailure(deps.db) : undefined;
  const liveRows = deps.db
    .select({ relativePath: coldThreadArchives.relativePath })
    .from(coldThreadArchives)
    .where(
      and(
        ne(coldThreadArchives.state, "hot"),
        isNotNull(coldThreadArchives.relativePath),
      ),
    )
    .all();
  const obsoleteRows = deps.db
    .select({ relativePath: coldArchiveObsoleteFiles.relativePath })
    .from(coldArchiveObsoleteFiles)
    .all();
  const toPaths = (rows: ReadonlyArray<{ relativePath: string | null }>) =>
    rows.flatMap((row) =>
      row.relativePath === null
        ? []
        : [resolveColdArchivePath(deps.config.dataDir, row.relativePath)],
    );
  const databasePath = client.name;
  const [databaseBytes, walBytes, liveBytes, obsoleteBytes] = await Promise.all(
    [
      fileBytes(databasePath),
      fileBytes(`${databasePath}-wal`),
      sumFileBytes(toPaths(liveRows)),
      sumFileBytes(toPaths(obsoleteRows)),
    ],
  );
  return {
    autoVacuumMode: getDatabaseAutoVacuumMode(client),
    coldThreadCount,
    eligibleCount,
    enabled: policy.enabled,
    lastFailure:
      failure === undefined
        ? null
        : {
            attempts: failure.attempts,
            category: toMoveFailureCategory(failure.category),
            threadId: failure.threadId,
          },
    moveAfterDays: policy.moveAfterDays,
    movedBytes: totals?.moved ?? 0,
    nextRetryAt: failure?.nextRetryAt ?? null,
    obsoleteFailure: getLatestColdArchiveObsoleteFailure(deps.db),
    pendingMoveCount,
    restoredBytes: totals?.restored ?? 0,
    returnedBytes: getColdStorageReturnedBytes(deps.db),
    storage: {
      databaseBytes,
      databaseFreelistBytes: getDatabaseFreelistStats(client).freelistBytes,
      databaseWalBytes: walBytes,
      liveColdArchiveBytes: liveBytes,
      liveColdArchiveFiles: liveRows.length,
      obsoleteColdArchiveBytes: obsoleteBytes,
      obsoleteColdArchiveFiles: obsoleteRows.length,
    },
  };
}

export function getCachedColdStorageStatus(
  deps: ColdMoveDeps,
  now: number = Date.now(),
): Promise<ColdStorageStatusResponse> {
  return readCachedColdStorageStatus(deps.db, now, () =>
    getColdStorageStatus(deps, now),
  );
}
