import {
  attachColdRestoreStaging,
  beginColdRestoreStaging,
  commitColdRestoreStaging,
  createColdRestoreStagingTable,
  createColdRestoreStagingWriter,
  createConnection,
  detachColdRestoreStaging,
  publishColdRestoreArchive,
  rollbackColdRestoreStaging,
} from "@bb/db";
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
    const connection = db;
    createColdRestoreStagingTable(connection);
    const writer = createColdRestoreStagingWriter(connection);
    let processedRows = 0;
    beginColdRestoreStaging(connection);
    try {
      await readColdArchive({
        metadata: start.archive,
        path: start.archivePath,
        signal: args.signal,
        sink: async (row) => {
          writer.insert(row);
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
      commitColdRestoreStaging(connection);
    } catch (error) {
      rollbackColdRestoreStaging(connection);
      throw error;
    }
    return { processedRows, totalRows: start.archive.rowCount };
  } finally {
    db?.$client.close();
  }
}

function closePublishConnection(
  db: ReturnType<typeof createConnection> | undefined,
  attached: boolean,
): unknown {
  let failure: unknown;
  try {
    if (attached && db !== undefined) detachColdRestoreStaging(db);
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

function publish(): number {
  if (start === undefined)
    throw new Error("Restore child did not receive start data.");
  const expected = start.archive;
  const db = createConnection(start.databasePath);
  let attached = false;
  try {
    db.$client.pragma(`max_page_count = ${start.maxPageCount}`);
    db.$client.pragma("synchronous = FULL");
    attachColdRestoreStaging(db, start.stagingPath);
    attached = true;
    db.transaction(
      (tx) => publishColdRestoreArchive(tx, db.$client, expected),
      { behavior: "immediate" },
    );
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
