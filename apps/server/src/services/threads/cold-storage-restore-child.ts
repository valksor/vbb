import {
  coldThreadArchives,
  createConnection,
  threads,
  type DbQueryConnection,
} from "@bb/db";
import { eq } from "drizzle-orm";
import { open, rm } from "node:fs/promises";
import { readColdArchive } from "./cold-storage-format.js";
import {
  parseRestoreChildCommand,
  type RestoreChildMessage,
  type RestoreChildStart,
} from "./cold-storage-restore-ipc.js";

type ChildState =
  | "waiting"
  | "staging"
  | "prepared"
  | "publishing"
  | "finished";

let state: ChildState = "waiting";
let start: RestoreChildStart | undefined;
let ownsStagingFile = false;
let stageAbort: AbortController | undefined;
let activeStage:
  | Promise<{ processedRows: number; totalRows: number }>
  | undefined;
let committed = false;
let committedRows = 0;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | null {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return null;
}

async function send(message: RestoreChildMessage): Promise<void> {
  if (!process.connected || process.send === undefined) return;
  await new Promise<void>((resolve, reject) => {
    process.send?.(message, (error) =>
      error === null ? resolve() : reject(error),
    );
  });
}

function exit(): void {
  process.removeAllListeners("message");
  if (process.connected) process.disconnect();
}

async function removeOwnedStagingFiles(): Promise<string | undefined> {
  if (!ownsStagingFile || start === undefined) return undefined;
  try {
    await Promise.all([
      rm(start.stagingPath, { force: true }),
      rm(`${start.stagingPath}-shm`, { force: true }),
      rm(`${start.stagingPath}-wal`, { force: true }),
      rm(`${start.stagingPath}-journal`, { force: true }),
    ]);
    return undefined;
  } catch (error) {
    return `staging cleanup failed: ${errorMessage(error)}`;
  }
}

async function finish(message: RestoreChildMessage): Promise<void> {
  if (state === "finished") return;
  state = "finished";
  try {
    await send(message);
  } catch (error) {
    process.emitWarning(
      `Cold restore IPC delivery failed: ${errorMessage(error)}`,
    );
  }
  exit();
}

async function fail(error: unknown, waitForStage = true): Promise<void> {
  if (waitForStage && state === "staging") {
    stageAbort?.abort();
    await activeStage?.catch(() => undefined);
  }
  const cleanupWarning = await removeOwnedStagingFiles();
  if (committed) {
    await finish({
      cleanupWarning:
        cleanupWarning === undefined
          ? `post-commit failure: ${errorMessage(error)}`
          : `post-commit failure: ${errorMessage(error)}; ${cleanupWarning}`,
      kind: "published",
      restoredRows: committedRows,
    });
    return;
  }
  await finish({
    code: errorCode(error),
    kind: "failed",
    message:
      cleanupWarning === undefined
        ? errorMessage(error)
        : `${errorMessage(error)}; ${cleanupWarning}`,
  });
}

function descriptorMatches(
  archive: typeof coldThreadArchives.$inferSelect,
  expected: RestoreChildStart["archive"],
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

async function stage(args: {
  signal: AbortSignal;
}): Promise<{ processedRows: number; totalRows: number }> {
  if (start === undefined)
    throw new Error("Restore child did not receive start data.");
  const handle = await open(start.stagingPath, "wx", 0o600);
  await handle.close();
  ownsStagingFile = true;
  if (state !== "staging") {
    throw new Error("Restore child staging was canceled.");
  }
  let db: ReturnType<typeof createConnection> | undefined;
  try {
    db = createConnection(start.stagingPath);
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
    const insert = db.$client.prepare(
      `INSERT INTO staged_events
        (id, thread_id, environment_id, scope_kind, turn_id, provider_thread_id, sequence, type, item_id, item_kind, parent_tool_call_id, data, created_at)
       VALUES (@id, @threadId, @environmentId, @scopeKind, @turnId, @providerThreadId, @sequence, @type, @itemId, @itemKind, @parentToolCallId, @data, @createdAt)`,
    );
    let processedRows = 0;
    db.$client.exec("BEGIN");
    try {
      await readColdArchive({
        metadata: start.archive,
        path: start.archivePath,
        signal: args.signal,
        sink: async (row) => {
          insert.run(row);
          processedRows += 1;
          if (processedRows % 128 === 0) {
            await send({
              kind: "progress",
              processedRows,
              totalRows: start!.archive.rowCount,
            });
          }
        },
      });
      db.$client.exec("COMMIT");
    } catch (error) {
      db.$client.exec("ROLLBACK");
      throw error;
    }
    return { processedRows, totalRows: start.archive.rowCount };
  } finally {
    db?.$client.close();
  }
}

const EVENT_COLUMNS =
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

function closePublishConnection(
  db: ReturnType<typeof createConnection> | undefined,
  attached: boolean,
): unknown {
  let failure: unknown;
  try {
    if (attached) db?.$client.exec("DETACH DATABASE cold_restore_stage");
  } catch (error) {
    failure = error;
  }
  try {
    db?.$client.close();
  } catch (error) {
    failure ??= error;
  }
  return failure;
}

function publishTransaction(
  db: DbQueryConnection,
  client: ReturnType<typeof createConnection>["$client"],
  expected: RestoreChildStart["archive"],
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
      `INSERT INTO main.events (${EVENT_COLUMNS})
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

function publish(): number {
  if (start === undefined)
    throw new Error("Restore child did not receive start data.");
  const expected = start.archive;
  const db = createConnection(start.databasePath);
  let attached = false;
  try {
    db.$client.pragma(`max_page_count = ${start.maxPageCount}`);
    db.$client.pragma("synchronous = FULL");
    db.$client
      .prepare("ATTACH DATABASE ? AS cold_restore_stage")
      .run(start.stagingPath);
    attached = true;
    db.transaction((tx) => publishTransaction(tx, db.$client, expected), {
      behavior: "immediate",
    });
    committed = true;
    committedRows = expected.rowCount;
  } catch (error) {
    closePublishConnection(db, attached);
    throw error;
  }
  const cleanupFailure = closePublishConnection(db, attached);
  if (cleanupFailure !== undefined)
    process.emitWarning(
      `Cold restore publication cleanup failed: ${errorMessage(cleanupFailure)}`,
    );
  return committedRows;
}

async function handleMessage(message: unknown): Promise<void> {
  let command;
  try {
    command = parseRestoreChildCommand(message);
  } catch (error) {
    await fail(error);
    return;
  }
  if (command.kind === "start") {
    if (state !== "waiting") {
      await fail(
        new Error("Restore child received a duplicate start message."),
      );
      return;
    }
    start = command.start;
    state = "staging";
    stageAbort = new AbortController();
    try {
      activeStage = stage({ signal: stageAbort.signal });
      const progress = await activeStage;
      if (state !== "staging") return;
      state = "prepared";
      await send({ kind: "prepared", ...progress });
    } catch (error) {
      await fail(error, false);
    } finally {
      activeStage = undefined;
      stageAbort = undefined;
    }
    return;
  }
  if (state !== "prepared") {
    await fail(
      new Error("Restore child received publish before staging completed."),
    );
    return;
  }
  state = "publishing";
  try {
    const restoredRows = publish();
    const cleanupWarning = await removeOwnedStagingFiles();
    await finish({ cleanupWarning, kind: "published", restoredRows });
  } catch (error) {
    await fail(error);
  }
}

process.on("message", (message: unknown) => {
  void handleMessage(message);
});
process.on("disconnect", () => {
  if (state !== "finished") {
    void fail(new Error("Restore child parent disconnected."));
  }
});
