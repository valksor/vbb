import { fork, type ChildProcess, type Serializable } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statfsSync } from "node:fs";
import { chmod, mkdir, readdir, realpath, rm, statfs } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import {
  bumpThreadEventRewriteGeneration,
  coldThreadArchives,
  threads,
  type DbConnection,
  type DbQueryConnection,
} from "@bb/db";
import { and, eq, or } from "drizzle-orm";
import { createJobRegistry } from "../lib/job-registry.js";
import {
  isRestoreChildMessage,
  type RestoreChildMessage,
  type RestoreChildStart,
} from "./cold-storage-restore-ipc.js";

export type ColdRestoreState =
  | { state: "ready" }
  | { state: "cold"; threadId: string }
  | { state: "deleted"; threadId: string }
  | {
      jobId: string;
      phase: "staging" | "prepared" | "publishing";
      processedRows: number;
      state: "restoring";
      threadId: string;
      totalRows: number;
    }
  | {
      reason: "another_restore" | "unavailable";
      retryable: true;
      state: "busy";
      threadId: string;
    }
  | {
      category: RestoreFailureCategory;
      kind: RestoreFailureKind;
      nextRetryAt: number | null;
      state: "failed";
      threadId: string;
    };
export type RestoreFailureKind = "retryable" | "permanent";
export type RestoreFailureCategory =
  | "archive_missing"
  | "child_exit"
  | "conflict"
  | "insufficient_space"
  | "interrupted"
  | "io_error"
  | "unknown"
  | "unverified_history";
const RETRYABLE_CATEGORIES: ReadonlySet<string> = new Set([
  "child_exit",
  "insufficient_space",
  "interrupted",
  "io_error",
  "unknown",
]);
const RESTORE_RETRY_BASE_MS = 30_000;
const RESTORE_RETRY_MAX_MS = 30 * 60_000;
const EXPLICIT_RETRY_SPACING_MS = 10_000;
interface RestoreJob {
  id: string;
  phase: "staging" | "prepared" | "publishing";
  processedRows: number;
  state: "running" | "completed" | "failed" | "cancelled";
  threadId: string;
  totalRows: number;
}
interface ActiveRestoreChild {
  child: ChildProcess;
  closed: Promise<void>;
}
export interface ColdStorageRestoreCoordinator {
  cancel(threadId: string): Promise<void>;
  dispose(): Promise<void>;
  hasActiveRestore(): boolean;
  inspect(threadId: string): ColdRestoreState;
  recoverInterruptedRestores(): Promise<void>;
  request(threadId: string, options?: { retry?: boolean }): ColdRestoreState;
  waitForHistory(
    threadId: string,
    signal?: AbortSignal,
  ): Promise<ColdRestoreState>;
}

function isThreadGone(db: DbQueryConnection, threadId: string): boolean {
  const thread = db
    .select({ deletedAt: threads.deletedAt })
    .from(threads)
    .where(eq(threads.id, threadId))
    .get();
  return thread === undefined || thread.deletedAt !== null;
}

export function createColdStorageRestoreCoordinator(args: {
  dataDir: string;
  databasePath: string;
  db: DbConnection;
  logger: { warn(data: object, message: string): void };
  notifyHistoryRewritten(threadId: string): void;
  now?: () => number;
  onRestored(threadId: string): void;
}): ColdStorageRestoreCoordinator {
  const now = args.now ?? Date.now;
  const root = join(dirname(args.databasePath), ".cold-restore");
  const failures = new Map<string, RestoreFailure>();
  const attempts = new Map<string, number>();
  const explicitRetryAt = new Map<string, number>();
  const executions = new Set<Promise<unknown>>();
  const executionsByThread = new Map<string, Promise<unknown>>();
  let disposed = false;
  let active: ActiveRestoreChild | undefined;
  let recovery: Promise<void> | undefined;
  const registry = createJobRegistry<RestoreJob>({
    isActive: (job) => job.state === "running",
    fail: (job) => ({ ...job, state: "failed" }),
    notifyChanged: () => {},
  });
  const archive = (threadId: string) =>
    args.db
      .select()
      .from(coldThreadArchives)
      .where(eq(coldThreadArchives.threadId, threadId))
      .get();
  const hot = (threadId: string) => archive(threadId)?.state === "hot";
  const toState = (job: RestoreJob): ColdRestoreState => ({
    jobId: job.id,
    phase: job.phase,
    processedRows: job.processedRows,
    state: "restoring",
    threadId: job.threadId,
    totalRows: job.totalRows,
  });
  function inspect(threadId: string): ColdRestoreState {
    const job = registry
      .list()
      .find(
        (candidate) =>
          candidate.threadId === threadId && candidate.state === "running",
      );
    if (job) return toState(job);
    const descriptor = archive(threadId);
    if (!descriptor || descriptor.state === "hot") return { state: "ready" };
    if (descriptor.state === "cold") return { state: "cold", threadId };
    const failure = failures.get(threadId) ?? restoreFailureFromRow(descriptor);
    return { ...failure, state: "failed", threadId };
  }
  async function cleanup(path: string, threadId: string): Promise<void> {
    try {
      await Promise.all([
        rm(path, { force: true }),
        rm(path + "-shm", { force: true }),
        rm(path + "-wal", { force: true }),
        rm(path + "-journal", { force: true }),
      ]);
    } catch (error) {
      args.logger.warn(
        { err: error, threadId },
        "Cold restore staging cleanup failed",
      );
    }
  }
  function finish(job: RestoreJob, rows: number): RestoreJob {
    if (!hot(job.threadId))
      throw Object.assign(
        new Error("Cold restore child exited without committing history."),
        { code: CHILD_EXIT_CODE },
      );
    attempts.delete(job.threadId);
    failures.delete(job.threadId);
    explicitRetryAt.delete(job.threadId);
    try {
      bumpThreadEventRewriteGeneration(args.db, job.threadId);
      args.notifyHistoryRewritten(job.threadId);
    } catch (error) {
      args.logger.warn(
        { err: error, threadId: job.threadId },
        "Cold restore history notification failed",
      );
    }
    try {
      args.onRestored(job.threadId);
    } catch (error) {
      args.logger.warn(
        { err: error, threadId: job.threadId },
        "Cold restore follow-up failed",
      );
    }
    return {
      ...job,
      phase: "publishing",
      processedRows: rows,
      state: "completed",
      totalRows: rows,
    };
  }
  async function run(input: {
    archive: typeof coldThreadArchives.$inferSelect;
    job: RestoreJob;
    set(job: RestoreJob): void;
    signal: AbortSignal;
  }): Promise<RestoreJob> {
    const { archive: descriptor, job, set, signal } = input;
    let staging: string | undefined;
    let child: ActiveRestoreChild | undefined;
    try {
      throwIfAborted(signal);
      const free = await freeBytes(dirname(args.databasePath));
      throwIfAborted(signal);
      if (disposed)
        throw new Error("Cold storage restore coordinator is disposed.");
      const relativePath = descriptor.relativePath;
      if (relativePath === null)
        throw new Error("Cold archive has no archive file to restore.");
      const needed = neededBytes(descriptor.uncompressedBytes);
      if (free === null || needed === null || free < needed) throw spaceError();
      if (disposed)
        throw new Error("Cold storage restore coordinator is disposed.");
      await mkdir(root, { mode: 0o700, recursive: true });
      await chmod(root, 0o700);
      throwIfAborted(signal);
      if (disposed)
        throw new Error("Cold storage restore coordinator is disposed.");
      staging = join(root, job.id + "-" + randomUUID() + ".db");
      const start: RestoreChildStart = {
        archive: { ...descriptor, relativePath },
        archivePath: await resolveContainedColdArchivePath(
          args.dataDir,
          relativePath,
        ),
        databasePath: args.databasePath,
        maxPageCount: pageLimit(args.db),
        stagingPath: staging,
      };
      if (disposed)
        throw new Error("Cold storage restore coordinator is disposed.");
      child = spawn();
      active = child;
      const result = await childRun({
        active: child,
        onProgress: (event) => {
          if (event.kind === "progress")
            set({
              ...job,
              processedRows: event.processedRows,
              totalRows: event.totalRows,
            });
          if (event.kind === "prepared")
            set({
              ...job,
              phase: "prepared",
              processedRows: event.processedRows,
              totalRows: event.totalRows,
            });
        },
        onPublishing: () =>
          set({
            ...job,
            phase: "publishing",
            processedRows: descriptor.rowCount,
            totalRows: descriptor.rowCount,
          }),
        signal,
        start,
      });
      if (result.cleanupWarning)
        args.logger.warn(
          { threadId: job.threadId, warning: result.cleanupWarning },
          "Cold restore child cleanup warning",
        );
      return finish(job, descriptor.rowCount);
    } catch (error) {
      if (hot(job.threadId)) return finish(job, descriptor.rowCount);
      const failure = classifyRestoreFailure(
        error,
        signal.aborted || disposed,
        now(),
        attempts,
        job.threadId,
      );
      args.logger.warn(
        { category: failure.category, err: error, threadId: job.threadId },
        "Cold history restore failed",
      );
      try {
        args.db
          .update(coldThreadArchives)
          .set({
            lastFailure: failure.category,
            lastFailureKind: failure.kind,
            nextRetryAt: failure.nextRetryAt,
            state: "failed",
            updatedAt: now(),
          })
          .where(eq(coldThreadArchives.threadId, job.threadId))
          .run();
        failures.delete(job.threadId);
      } catch (persistError) {
        failures.set(job.threadId, failure);
        args.logger.warn(
          { err: persistError, threadId: job.threadId },
          "Cold restore failure status could not be persisted",
        );
      }
      throw error;
    } finally {
      if (child)
        await close(child).catch((error: unknown) =>
          args.logger.warn(
            { err: error, threadId: job.threadId },
            "Cold restore child cleanup failed",
          ),
        );
      if (active === child) active = undefined;
      if (staging) await cleanup(staging, job.threadId);
    }
  }
  function hasRestoreSpace(threadId: string): boolean {
    const descriptor = archive(threadId);
    if (descriptor === undefined) return false;
    try {
      const free = availableBytes(statfsSync(dirname(args.databasePath)));
      const needed = neededBytes(descriptor.uncompressedBytes);
      return free !== null && needed !== null && free >= needed;
    } catch {
      return false;
    }
  }
  function request(
    threadId: string,
    options: { retry?: boolean } = {},
  ): ColdRestoreState {
    const current = inspect(threadId);
    if (current.state === "ready") return current;
    if (disposed || recovery !== undefined)
      return {
        reason: "unavailable",
        retryable: true,
        state: "busy",
        threadId,
      };
    if (isThreadGone(args.db, threadId)) return { state: "deleted", threadId };
    if (current.state === "restoring") return current;
    if (
      current.state === "failed" &&
      !options.retry &&
      (current.kind === "permanent" ||
        (current.nextRetryAt !== null && now() < current.nextRetryAt)) &&
      !(current.category === "insufficient_space" && hasRestoreSpace(threadId))
    )
      return current;
    if (options.retry) {
      const last = explicitRetryAt.get(threadId);
      if (last !== undefined && now() - last < EXPLICIT_RETRY_SPACING_MS)
        return current;
      if (current.state === "failed" && !hasRestoreSpace(threadId))
        return current;
    }
    if (
      registry
        .list()
        .some((job) => job.state === "running" && job.threadId !== threadId)
    )
      return {
        reason: "another_restore",
        retryable: true,
        state: "busy",
        threadId,
      };
    const descriptor = archive(threadId);
    const unsaved = failures.get(threadId);
    if (
      descriptor?.state === "restoring" &&
      (options.retry || current.state === "failed") &&
      unsaved !== undefined
    ) {
      args.db
        .update(coldThreadArchives)
        .set({
          lastFailure: unsaved.category,
          lastFailureKind: unsaved.kind,
          nextRetryAt: unsaved.nextRetryAt,
          state: "failed",
          updatedAt: now(),
        })
        .where(eq(coldThreadArchives.threadId, threadId))
        .run();
      failures.delete(threadId);
      return request(threadId, options);
    }
    if (
      !descriptor ||
      (descriptor.state !== "cold" && descriptor.state !== "failed")
    )
      return inspect(threadId);
    const claim = args.db.transaction(
      (tx) =>
        isThreadGone(tx, threadId)
          ? "deleted"
          : tx
              .update(coldThreadArchives)
              .set({
                lastFailure: null,
                lastFailureKind: null,
                nextRetryAt: null,
                state: "restoring",
                updatedAt: now(),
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
              .run(),
      { behavior: "immediate" },
    );
    if (claim === "deleted") return { state: "deleted", threadId };
    if (claim.changes !== 1) return inspect(threadId);
    if (options.retry) explicitRetryAt.set(threadId, now());
    const job = registry.start({
      key: threadId,
      lane: "cold-history-restore",
      create: (id) => ({
        id,
        phase: "staging",
        processedRows: 0,
        state: "running",
        threadId,
        totalRows: descriptor.rowCount,
      }),
      run: (context) => {
        const execution = run({ archive: descriptor, ...context });
        executions.add(execution);
        executionsByThread.set(threadId, execution);
        return execution.finally(() => {
          executions.delete(execution);
          if (executionsByThread.get(threadId) === execution)
            executionsByThread.delete(threadId);
        });
      },
    });
    return toState(job);
  }
  return {
    request,
    inspect,
    hasActiveRestore() {
      return registry.list().some((job) => job.state === "running");
    },
    async cancel(threadId) {
      const running = registry
        .list()
        .find((job) => job.threadId === threadId && job.state === "running");
      if (running === undefined) return;
      registry.cancel(running.id, {
        queued: (entry) => ({ ...entry, state: "cancelled" }),
        running: (entry) => ({ ...entry, state: "cancelled" }),
      });
      await Promise.allSettled([executionsByThread.get(threadId)]);
    },
    async waitForHistory(threadId, signal) {
      const result = request(threadId);
      if (result.state !== "restoring") return result;
      const settled = registry.settled(result.jobId);
      if (!settled) return inspect(threadId);
      await wait(settled, signal);
      return inspect(threadId);
    },
    recoverInterruptedRestores() {
      if (recovery !== undefined) return recovery;
      recovery = (async () => {
        if (registry.list().some((job) => job.state === "running")) return;
        await removeAbandoned(root, args.logger);
        if (!disposed) {
          args.db
            .update(coldThreadArchives)
            .set({
              lastFailure: "interrupted",
              lastFailureKind: "retryable",
              nextRetryAt: now(),
              state: "failed",
              updatedAt: now(),
            })
            .where(eq(coldThreadArchives.state, "restoring"))
            .run();
        }
      })().finally(() => {
        recovery = undefined;
      });
      return recovery;
    },
    async dispose() {
      disposed = true;
      for (const job of registry.list())
        if (job.state === "running")
          registry.cancel(job.id, {
            queued: (entry) => ({ ...entry, state: "cancelled" }),
            running: (entry) => ({ ...entry, state: "cancelled" }),
          });
      if (active) await close(active);
      await Promise.allSettled(executions);
      await recovery;
    },
  };
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}
const CHILD_EXIT_CODE = "COLD_RESTORE_CHILD_EXIT";
const CHILD_STDERR_LIMIT = 2_048;
interface RestoreFailure {
  category: RestoreFailureCategory;
  kind: RestoreFailureKind;
  nextRetryAt: number | null;
}
function spaceError(): Error {
  return Object.assign(
    new Error("History remains stored. Free disk space and retry restoration."),
    { code: "ENOSPC" },
  );
}
function categorize(
  error: unknown,
  interrupted: boolean,
): RestoreFailureCategory {
  if (interrupted) return "interrupted";
  const code = errorCode(error) ?? "";
  const message = error instanceof Error ? error.message : String(error);
  if (
    code === "SQLITE_FULL" ||
    code === "ENOSPC" ||
    /SQLITE_FULL|ENOSPC/.test(message)
  )
    return "insufficient_space";
  if (code === CHILD_EXIT_CODE || message.startsWith("Restore child exited"))
    return "child_exit";
  if (code === "ENOENT" || message.startsWith("Cold archive has no archive file"))
    return "archive_missing";
  if (
    code.startsWith("SQLITE_CONSTRAINT") ||
    message.startsWith("Cold archive conflicts")
  )
    return "conflict";
  if (
    code.startsWith("Z_") ||
    code === "ERR_ENCODING_INVALID_ENCODED_DATA" ||
    message.startsWith("Cold archive") ||
    message.startsWith("Cold restore staging")
  )
    return "unverified_history";
  if (code === "EIO" || code.startsWith("SQLITE_IOERR") || code === "EMFILE")
    return "io_error";
  return "unknown";
}
function retryDelayMs(attempt: number): number {
  return Math.min(
    RESTORE_RETRY_MAX_MS,
    RESTORE_RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 16),
  );
}
function classifyRestoreFailure(
  error: unknown,
  interrupted: boolean,
  timestamp: number,
  attempts: Map<string, number>,
  threadId: string,
): RestoreFailure {
  const category = categorize(error, interrupted);
  if (!RETRYABLE_CATEGORIES.has(category))
    return { category, kind: "permanent", nextRetryAt: null };
  if (category === "interrupted")
    return { category, kind: "retryable", nextRetryAt: timestamp };
  const attempt = (attempts.get(threadId) ?? 0) + 1;
  attempts.set(threadId, attempt);
  return {
    category,
    kind: "retryable",
    nextRetryAt: timestamp + retryDelayMs(attempt),
  };
}
export function restoreFailureFromRow(
  descriptor: typeof coldThreadArchives.$inferSelect,
): RestoreFailure {
  const category = isFailureCategory(descriptor.lastFailure)
    ? descriptor.lastFailure
    : "unknown";
  return {
    category,
    kind: descriptor.lastFailureKind ?? "retryable",
    nextRetryAt: descriptor.nextRetryAt,
  };
}
function isFailureCategory(
  value: string | null,
): value is RestoreFailureCategory {
  return (
    value === "archive_missing" ||
    value === "child_exit" ||
    value === "conflict" ||
    value === "insufficient_space" ||
    value === "interrupted" ||
    value === "io_error" ||
    value === "unknown" ||
    value === "unverified_history"
  );
}
function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted)
    throw signal.reason ?? new Error("History restoration was canceled.");
}
function neededBytes(bytes: number): number | null {
  const total = BigInt(bytes) * 6n + 16n * 1024n * 1024n;
  return total <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(total) : null;
}
function availableBytes(fs: {
  bavail: number | bigint;
  bsize: number | bigint;
}): number | null {
  const total = BigInt(fs.bavail) * BigInt(fs.bsize);
  return total <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(total) : null;
}
async function freeBytes(path: string): Promise<number | null> {
  return availableBytes(await statfs(path));
}
function pageLimit(db: DbConnection): number {
  const value = db.$client.pragma("max_page_count", { simple: true });
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error("SQLite max_page_count is invalid.");
  return value;
}
export function resolveColdArchivePath(
  dataDir: string,
  relativePath: string,
): string {
  const root = resolve(dataDir, "cold-history");
  const absolute = resolve(dataDir, relativePath);
  if (!absolute.startsWith(root + sep))
    throw new Error("Cold archive path is outside the cold-history directory.");
  return absolute;
}
export async function assertColdParentContained(
  dataDir: string,
  absolutePath: string,
): Promise<void> {
  const parent = await realpath(dirname(absolutePath));
  const root = await realpath(resolve(dataDir, "cold-history"));
  if (parent !== root && !parent.startsWith(root + sep))
    throw new Error("Cold archive path is outside the cold-history directory.");
}
export function assertColdParentContainedSync(
  dataDir: string,
  absolutePath: string,
): void {
  const parent = realpathSync(dirname(absolutePath));
  const root = realpathSync(resolve(dataDir, "cold-history"));
  if (parent !== root && !parent.startsWith(root + sep))
    throw new Error("Cold archive path is outside the cold-history directory.");
}
async function resolveContainedColdArchivePath(
  dataDir: string,
  relativePath: string,
): Promise<string> {
  const absolute = resolveColdArchivePath(dataDir, relativePath);
  await assertColdParentContained(dataDir, absolute);
  return absolute;
}
function spawn(): ActiveRestoreChild {
  const source = import.meta.filename.endsWith(".ts");
  const child = fork(
    join(
      import.meta.dirname,
      source
        ? "cold-storage-restore-child.ts"
        : "cold-storage-restore-child.js",
    ),
    [],
    {
      execArgv: source ? ["--conditions=source", "--import", "tsx"] : [],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  return {
    child,
    closed: new Promise((resolve) => {
      child.once("close", () => resolve());
    }),
  };
}
async function removeAbandoned(
  root: string,
  logger: { warn(data: object, message: string): void },
): Promise<void> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    await Promise.all(
      entries
        .filter(
          (entry) =>
            /^[0-9a-f-]+\.db(?:-(?:shm|wal|journal))?$/.test(entry.name) &&
            entry.isFile(),
        )
        .map((entry) => rm(join(root, entry.name), { force: true })),
    );
  } catch (error) {
    if (errorCode(error) !== "ENOENT")
      logger.warn(
        { err: error },
        "Cold restore abandoned staging cleanup failed",
      );
  }
}
async function close(active: ActiveRestoreChild): Promise<void> {
  if (active.child.exitCode === null && active.child.signalCode === null)
    active.child.kill();
  await active.closed;
}
function send(child: ChildProcess, value: Serializable): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!child.send)
      return reject(new Error("Restore child IPC channel is unavailable."));
    child.send(value, (error) => (error ? reject(error) : resolve()));
  });
}
function childRun(args: {
  active: ActiveRestoreChild;
  onProgress(message: RestoreChildMessage): void;
  onPublishing(): void;
  signal: AbortSignal;
  start: RestoreChildStart;
}): Promise<Extract<RestoreChildMessage, { kind: "published" }>> {
  let stderr = "";
  const child = args.active.child;
  return new Promise((resolve, reject) => {
    let terminal:
      | { error: unknown }
      | { value: Extract<RestoreChildMessage, { kind: "published" }> }
      | undefined;
    const clean = () => {
      child.off("message", receive);
      child.off("error", rejectClosed);
      child.off("exit", exit);
      child.stderr?.off("data", stderrData);
      args.signal.removeEventListener("abort", abort);
    };
    const settle = (
      result:
        | { error: unknown }
        | { value: Extract<RestoreChildMessage, { kind: "published" }> },
    ) => {
      if (terminal !== undefined) return;
      terminal = result;
      const finish = (closeError?: unknown) => {
        clean();
        if (closeError !== undefined) {
          reject(closeError);
          return;
        }
        if ("value" in result) resolve(result.value);
        else reject(result.error);
      };
      if ("error" in result)
        void close(args.active).then(() => finish(), finish);
      else void args.active.closed.then(() => finish(), finish);
    };
    const rejectClosed = (error: unknown) => settle({ error });
    const exit = (exitCode: number | null, signal: NodeJS.Signals | null) =>
      rejectClosed(
        Object.assign(
          new Error(
            "Restore child exited before publication: " +
              (exitCode ?? signal) +
              "; " +
              stderr,
          ),
          { code: CHILD_EXIT_CODE },
        ),
      );
    const abort = () =>
      rejectClosed(
        args.signal.reason ?? new Error("History restoration was canceled."),
      );
    const stderrData = (chunk: Buffer | string) => {
      stderr = (stderr + chunk).slice(-CHILD_STDERR_LIMIT);
    };
    const receive = (value: unknown) => {
      if (terminal !== undefined) return;
      if (!isRestoreChildMessage(value))
        return rejectClosed(new Error("Restore child sent invalid IPC data."));
      args.onProgress(value);
      if (value.kind === "prepared") {
        args.onPublishing();
        void send(child, { kind: "publish" }).catch(rejectClosed);
      } else if (value.kind === "failed") {
        rejectClosed(
          Object.assign(new Error(value.message), { code: value.code }),
        );
      } else if (value.kind === "published") {
        settle({ value });
      }
    };
    child.on("message", receive);
    child.on("error", rejectClosed);
    child.on("exit", exit);
    child.stderr?.on("data", stderrData);
    args.signal.addEventListener("abort", abort, { once: true });
    void send(child, { kind: "start", start: args.start }).catch(rejectClosed);
  });
}
async function wait<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(signal.reason ?? new Error("History wait aborted."));
    };
    const cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}
