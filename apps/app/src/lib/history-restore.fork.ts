import { toRecord } from "@bb/core-ui";

export const HISTORY_RESTORE_POLL_MS = 1_000;

export type HistoryRestoreState =
  | {
      kind: "pending";
      processedRows: number | null;
      stage: "not_loaded" | "restoring" | "busy";
      totalRows: number | null;
    }
  | {
      kind: "failed";
      message: string;
      permanent: boolean;
    };

function readCountDetail(
  details: Record<string, unknown> | null,
  key: string,
): number | null {
  const value = details?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function readHistoryRestoreState(
  error: unknown,
): HistoryRestoreState | null {
  const body = toRecord(toRecord(error)?.body);
  if (body === null) return null;
  const details = toRecord(body.details);
  switch (body.code) {
    case "history_not_loaded":
      return {
        kind: "pending",
        processedRows: null,
        stage: "not_loaded",
        totalRows: null,
      };
    case "restore_in_progress":
      return {
        kind: "pending",
        processedRows: readCountDetail(details, "processedRows"),
        stage: "restoring",
        totalRows: readCountDetail(details, "totalRows"),
      };
    case "restore_busy":
      return {
        kind: "pending",
        processedRows: null,
        stage: "busy",
        totalRows: null,
      };
    case "restore_failed":
    case "history_unavailable":
      return {
        kind: "failed",
        message:
          typeof body.message === "string"
            ? body.message
            : "The thread's history could not be restored.",
        permanent: body.code === "history_unavailable",
      };
    default:
      return null;
  }
}

export function isHistoryRestorePending(error: unknown): boolean {
  return readHistoryRestoreState(error)?.kind === "pending";
}
