import { describe, expect, it } from "vitest";
import {
  isHistoryRestorePending,
  readHistoryRestoreState,
} from "./history-restore.fork";

function httpError(code: string, details?: object, message = "Stored message") {
  return Object.assign(new Error(`HTTP 503: ${message}`), {
    body: { code, details, message },
    code,
    status: 503,
  });
}

describe("readHistoryRestoreState", () => {
  it("reads progress from a restore in progress", () => {
    expect(
      readHistoryRestoreState(
        httpError("restore_in_progress", {
          processedRows: 12,
          state: "restoring",
          totalRows: 40,
        }),
      ),
    ).toEqual({
      kind: "pending",
      processedRows: 12,
      stage: "restoring",
      totalRows: 40,
    });
  });

  it("treats history_not_loaded as pending, not as an already running restore", () => {
    expect(readHistoryRestoreState(httpError("history_not_loaded"))).toEqual({
      kind: "pending",
      processedRows: null,
      stage: "not_loaded",
      totalRows: null,
    });
  });

  it("treats a busy restore as pending", () => {
    expect(readHistoryRestoreState(httpError("restore_busy"))).toMatchObject({
      kind: "pending",
      stage: "busy",
    });
  });

  it("keeps the stored message for retryable and permanent failures", () => {
    expect(
      readHistoryRestoreState(httpError("restore_failed", {}, "Disk full")),
    ).toEqual({ kind: "failed", message: "Disk full", permanent: false });
    expect(
      readHistoryRestoreState(
        httpError("history_unavailable", {}, "File missing"),
      ),
    ).toEqual({ kind: "failed", message: "File missing", permanent: true });
  });

  it("ignores other errors and malformed bodies", () => {
    expect(readHistoryRestoreState(httpError("invalid_request"))).toBeNull();
    expect(readHistoryRestoreState(new Error("offline"))).toBeNull();
    expect(readHistoryRestoreState({ body: "text" })).toBeNull();
    expect(readHistoryRestoreState(null)).toBeNull();
    expect(
      readHistoryRestoreState(
        httpError("restore_in_progress", { processedRows: "x" }),
      ),
    ).toMatchObject({ processedRows: null, totalRows: null });
  });

  it("only reports pending states as pending", () => {
    expect(isHistoryRestorePending(httpError("restore_in_progress"))).toBe(true);
    expect(isHistoryRestorePending(httpError("restore_failed"))).toBe(false);
    expect(isHistoryRestorePending(httpError("history_unavailable"))).toBe(false);
  });
});
