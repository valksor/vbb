import { describe, expect, it } from "vitest";
import {
  historyNotReadyError,
  type ThreadHistoryNotReadyState,
} from "../../../src/services/threads/cold-storage.js";

const threadId = "thr_errors";

describe("history not ready errors", () => {
  const cases: {
    body: Record<string, unknown>;
    name: string;
    now?: number;
    state: ThreadHistoryNotReadyState;
    status: number;
  }[] = [
    {
      body: { code: "restore_in_progress", retryable: true },
      name: "a restore in progress",
      state: {
        jobId: "job",
        phase: "staging",
        processedRows: 1,
        state: "restoring",
        threadId,
        totalRows: 2,
      },
      status: 503,
    },
    {
      body: {
        code: "restore_in_progress",
        details: { state: "cold" },
        message: "The thread's history is not loaded; retry this request.",
        retryable: true,
      },
      name: "a cold thread whose restore has not started",
      state: { state: "cold", threadId },
      status: 503,
    },
    {
      body: {
        code: "restore_busy",
        message:
          "Another thread's history is being restored; retry this request shortly.",
        retryable: true,
      },
      name: "another thread being restored",
      state: {
        reason: "another_restore",
        retryable: true,
        state: "busy",
        threadId,
      },
      status: 503,
    },
    {
      body: {
        code: "restore_busy",
        details: { reason: "unavailable" },
        message:
          "History restoration is temporarily unavailable; retry this request shortly.",
        retryable: true,
      },
      name: "restoration unavailable during startup or shutdown",
      state: {
        reason: "unavailable",
        retryable: true,
        state: "busy",
        threadId,
      },
      status: 503,
    },
    {
      body: {
        code: "restore_failed",
        details: {
          category: "insufficient_space",
          retryAfterSeconds: 30,
          state: "failed",
          threadId,
        },
        message:
          "History restoration failed because the disk is full. The history remains stored. The server retries automatically in 30 seconds; free disk space before then.",
        retryable: true,
      },
      name: "a retryable failure caused by missing disk space",
      now: 1_000,
      state: {
        category: "insufficient_space",
        kind: "retryable",
        nextRetryAt: 31_000,
        state: "failed",
        threadId,
      },
      status: 503,
    },
    {
      body: {
        code: "restore_failed",
        details: { retryAfterSeconds: 0 },
        message:
          "History restoration failed. The history remains stored; retry this request later.",
        retryable: true,
      },
      name: "a retryable failure whose backoff has passed",
      now: 90_000,
      state: {
        category: "io_error",
        kind: "retryable",
        nextRetryAt: 31_000,
        state: "failed",
        threadId,
      },
      status: 503,
    },
    {
      body: {
        code: "history_unavailable",
        message:
          "The stored history could not be verified. The archive is kept.",
        retryable: false,
      },
      name: "a permanent failure",
      state: {
        category: "unverified_history",
        kind: "permanent",
        nextRetryAt: null,
        state: "failed",
        threadId,
      },
      status: 409,
    },
    {
      body: {
        code: "restore_failed",
        details: { retryAfterSeconds: 0 },
        message:
          "History restoration failed because the disk is full. The history remains stored. Free disk space, then retry this request.",
        retryable: true,
      },
      name: "a disk-full failure that is due for a retry",
      now: 90_000,
      state: {
        category: "insufficient_space",
        kind: "retryable",
        nextRetryAt: 31_000,
        state: "failed",
        threadId,
      },
      status: 503,
    },
    {
      body: {
        code: "history_unavailable",
        details: { category: "archive_missing" },
        message:
          "The stored history file is missing and the history cannot be restored.",
        retryable: false,
      },
      name: "a permanent failure with a missing archive file",
      state: {
        category: "archive_missing",
        kind: "permanent",
        nextRetryAt: null,
        state: "failed",
        threadId,
      },
      status: 409,
    },
    {
      body: {
        code: "history_unavailable",
        details: { category: "conflict" },
        message:
          "The stored history conflicts with rows already in the database. The archive is kept.",
        retryable: false,
      },
      name: "a permanent failure caused by a conflict",
      state: {
        category: "conflict",
        kind: "permanent",
        nextRetryAt: null,
        state: "failed",
        threadId,
      },
      status: 409,
    },
    {
      body: { code: "thread_not_found" },
      name: "a deleted thread",
      state: { state: "deleted", threadId },
      status: 404,
    },
  ];

  it.each(cases)(
    "maps $name to one typed error",
    ({ body, now, state, status }) => {
      const error = historyNotReadyError(state, now);

      expect(error.status).toBe(status);
      expect(error.body).toMatchObject(body);
    },
  );
});
