import {
  COLD_STORAGE_MAX_MOVE_AFTER_DAYS,
  COLD_STORAGE_MIN_MOVE_AFTER_DAYS,
} from "@bb/domain";
import { z } from "zod";

const moveAfterDaysSchema = z
  .number()
  .int()
  .min(COLD_STORAGE_MIN_MOVE_AFTER_DAYS)
  .max(COLD_STORAGE_MAX_MOVE_AFTER_DAYS)
  .nullable();

export const coldStorageSettingsUpdateSchema = z
  .object({
    enabled: z.boolean().optional(),
    moveAfterDays: moveAfterDaysSchema.optional(),
  })
  .strict()
  .refine(
    (value) => value.enabled !== undefined || value.moveAfterDays !== undefined,
    "Provide enabled, moveAfterDays, or both.",
  );
export type ColdStorageSettingsUpdate = z.infer<
  typeof coldStorageSettingsUpdateSchema
>;

export interface ColdStorageSettingsResponse {
  enabled: boolean;
  moveAfterDays: number | null;
}

export type ColdStorageMoveFailureCategory =
  | "database_error"
  | "insufficient_space"
  | "io_error"
  | "unknown";

export interface ColdStorageLastFailure {
  attempts: number;
  category: ColdStorageMoveFailureCategory;
  threadId: string;
}

export interface ColdStorageObsoleteFailure {
  attempts: number;
  nextAttemptAt: number;
  relativePath: string;
}

export interface ColdStorageStatusResponse extends ColdStorageSettingsResponse {
  autoVacuumMode: "none" | "full" | "incremental";
  coldThreadCount: number;
  eligibleCount: number;
  lastFailure: ColdStorageLastFailure | null;
  movedBytes: number;
  nextRetryAt: number | null;
  obsoleteFailure: ColdStorageObsoleteFailure | null;
  pendingMoveCount: number;
  restoredBytes: number;
  returnedBytes: number;
  storage: {
    databaseBytes: number;
    databaseFreelistBytes: number;
    databaseWalBytes: number;
    liveColdArchiveBytes: number;
    liveColdArchiveFiles: number;
    obsoleteColdArchiveBytes: number;
    obsoleteColdArchiveFiles: number;
  };
}

export type ThreadHistoryRestoreResponse =
  | { state: "ready" }
  | { state: "restoring"; processedRows: number; totalRows: number };
