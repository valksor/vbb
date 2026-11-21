import { toRecord } from "@bb/core-ui";
import type { ThreadHistoryRestoreResponse } from "@bb/server-contract";
import { BbHttpError } from "./http-error.js";

export const HISTORY_RESTORE_POLL_MS = 1_000;
export const HISTORY_RESTORE_WAIT_TIMEOUT_MS = 5 * 60_000;

export interface ThreadHistoryRestoreProgress {
  processedRows: number | null;
  stage: "not_loaded" | "restoring" | "busy";
  totalRows: number | null;
}

export interface HistoryRestoreWaitOptions {
  now?: () => number;
  onProgress?: (progress: ThreadHistoryRestoreProgress) => void;
  pollMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  timeoutMs?: number;
}

function readCount(
  details: Record<string, unknown> | null,
  key: string,
): number | null {
  const value = details?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function readPendingHistoryRestore(
  error: unknown,
): ThreadHistoryRestoreProgress | null {
  if (!(error instanceof BbHttpError)) return null;
  const details = toRecord(toRecord(error.body)?.details);
  switch (error.code) {
    case "history_not_loaded":
      return { processedRows: null, stage: "not_loaded", totalRows: null };
    case "restore_in_progress":
      return {
        processedRows: readCount(details, "processedRows"),
        stage: "restoring",
        totalRows: readCount(details, "totalRows"),
      };
    case "restore_busy":
      return { processedRows: null, stage: "busy", totalRows: null };
    default:
      return null;
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function retryWhileHistoryRestores<T>(
  run: () => Promise<T>,
  options: HistoryRestoreWaitOptions = {},
): Promise<T> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + (options.timeoutMs ?? HISTORY_RESTORE_WAIT_TIMEOUT_MS);
  for (;;) {
    try {
      return await run();
    } catch (error) {
      const pending = readPendingHistoryRestore(error);
      if (pending === null || now() >= deadline) throw error;
      options.onProgress?.(pending);
      await sleep(options.pollMs ?? HISTORY_RESTORE_POLL_MS, options.signal);
    }
  }
}

export async function waitForHistoryRestore(
  run: () => Promise<ThreadHistoryRestoreResponse>,
  options: HistoryRestoreWaitOptions = {},
): Promise<ThreadHistoryRestoreResponse> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + (options.timeoutMs ?? HISTORY_RESTORE_WAIT_TIMEOUT_MS);
  for (;;) {
    let progress: ThreadHistoryRestoreProgress;
    try {
      const response = await run();
      if (response.state === "ready") return response;
      progress = {
        processedRows: response.processedRows,
        stage: "restoring",
        totalRows: response.totalRows,
      };
    } catch (error) {
      const pending = readPendingHistoryRestore(error);
      if (pending === null) throw error;
      if (now() >= deadline) throw error;
      progress = pending;
    }
    if (now() >= deadline) {
      throw new Error(
        "The history restore is still running on the server; run the command again to keep waiting.",
      );
    }
    options.onProgress?.(progress);
    await sleep(options.pollMs ?? HISTORY_RESTORE_POLL_MS, options.signal);
  }
}
