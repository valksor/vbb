import {
  COLD_STORAGE_MAX_MOVE_AFTER_DAYS,
  COLD_STORAGE_MIN_MOVE_AFTER_DAYS,
} from "@bb/domain";
import type {
  ColdStorageSettingsResponse,
  ColdStorageSettingsUpdate,
  ColdStorageStatusResponse,
} from "@bb/server-contract";
import type { Command } from "commander";
import { action } from "../action.js";
import { CliUsageError } from "../cli-usage-error.js";
import { createCliBbSdk } from "../client.js";
import { outputJson } from "../command-result.js";

interface ColdStorageSetOptions {
  enabled?: string;
  json?: boolean;
  moveAfter?: string;
}

interface JsonOptions {
  json?: boolean;
}

const FAILURE_LABELS: Record<
  NonNullable<ColdStorageStatusResponse["lastFailure"]>["category"],
  string
> = {
  database_error: "database error",
  insufficient_space: "not enough disk space",
  io_error: "disk error",
  unknown: "unknown error",
};

const AUTO_VACUUM_LABELS: Record<
  ColdStorageStatusResponse["autoVacuumMode"],
  string
> = {
  full: "full",
  incremental: "incremental",
  none: "off",
};

function usageError(message: string): CliUsageError {
  return new CliUsageError({ code: "invalid_value", hint: null, message });
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), 4);
  return `${Number((value / 1024 ** index).toFixed(1))} ${["B", "KB", "MB", "GB", "TB"][index]}`;
}

function formatMoveAfter(days: number | null): string {
  return days === null ? "never" : `${days} ${days === 1 ? "day" : "days"}`;
}

function formatNextRetry(timestamp: number): string {
  return timestamp > Date.now()
    ? `retry at ${new Date(timestamp).toISOString()}`
    : "retry pending";
}

function formatLastFailure(status: ColdStorageStatusResponse): string {
  const failure = status.lastFailure;
  if (failure === null) return "none";
  const retry =
    status.nextRetryAt === null
      ? ""
      : `, ${formatNextRetry(status.nextRetryAt)}`;
  return `${FAILURE_LABELS[failure.category]}, thread ${failure.threadId}, attempt ${failure.attempts}${retry}`;
}

function printSettings(settings: ColdStorageSettingsResponse): void {
  console.log(`Cold storage: ${settings.enabled ? "on" : "off"}`);
  console.log(`Move after: ${formatMoveAfter(settings.moveAfterDays)}`);
}

function printStatus(status: ColdStorageStatusResponse): void {
  printSettings(status);
  console.log(`Eligible threads: ${status.eligibleCount}`);
  console.log(`Due now: ${status.pendingMoveCount}`);
  console.log(`In cold storage: ${status.coldThreadCount}`);
  console.log(`Last failure: ${formatLastFailure(status)}`);
  console.log(`History moved: ${formatBytes(status.movedBytes)}`);
  console.log(`History restored: ${formatBytes(status.restoredBytes)}`);
  console.log(`Returned to disk: ${formatBytes(status.returnedBytes)}`);
  console.log(`Database file: ${formatBytes(status.storage.databaseBytes)}`);
  console.log(
    `Database write-ahead log: ${formatBytes(status.storage.databaseWalBytes)}`,
  );
  console.log(
    `Reusable database pages: ${formatBytes(status.storage.databaseFreelistBytes)}`,
  );
  console.log(
    `Cold archive files: ${status.storage.liveColdArchiveFiles} (${formatBytes(status.storage.liveColdArchiveBytes)})`,
  );
  console.log(
    `Obsolete files awaiting deletion: ${status.storage.obsoleteColdArchiveFiles} (${formatBytes(status.storage.obsoleteColdArchiveBytes)})`,
  );
  console.log(
    `Database auto vacuum: ${AUTO_VACUUM_LABELS[status.autoVacuumMode]}`,
  );
}

function parseEnabled(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (value !== "true" && value !== "false") {
    throw usageError("Use true|false for --enabled.");
  }
  return value === "true";
}

function parseMoveAfter(value: string | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === "never") return null;
  const days = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (
    !Number.isInteger(days) ||
    days < COLD_STORAGE_MIN_MOVE_AFTER_DAYS ||
    days > COLD_STORAGE_MAX_MOVE_AFTER_DAYS
  ) {
    throw usageError(
      `Use a whole number of days from ${COLD_STORAGE_MIN_MOVE_AFTER_DAYS} to ${COLD_STORAGE_MAX_MOVE_AFTER_DAYS}, or never, for --move-after.`,
    );
  }
  return days;
}

export function registerColdStorageSettingsCommands(
  settings: Command,
  getUrl: () => string,
): void {
  const coldStorage = settings
    .command("cold-storage")
    .description(
      "Show or change whether archived thread history moves out of the main database",
    );

  coldStorage
    .command("show", { isDefault: true })
    .description(
      "Show cold storage settings, eligible and cold threads, last failure, and file sizes",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOptions) => {
        const status =
          await createCliBbSdk(getUrl()).experimental_coldStorage.status();
        if (outputJson(opts, status)) return;
        printStatus(status);
      }),
    );

  coldStorage
    .command("set")
    .description("Turn cold storage on or off and set how long history waits")
    .option("--enabled <true|false>", "Move archived history to cold storage")
    .option(
      "--move-after <days|never>",
      `Days after archiving or the last read before history moves (${COLD_STORAGE_MIN_MOVE_AFTER_DAYS}-${COLD_STORAGE_MAX_MOVE_AFTER_DAYS}), or never`,
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: ColdStorageSetOptions) => {
        const enabled = parseEnabled(opts.enabled);
        const moveAfterDays = parseMoveAfter(opts.moveAfter);
        if (enabled === undefined && moveAfterDays === undefined) {
          throw usageError("Pass --enabled, --move-after, or both.");
        }
        const update: ColdStorageSettingsUpdate = {
          ...(enabled === undefined ? {} : { enabled }),
          ...(moveAfterDays === undefined ? {} : { moveAfterDays }),
        };
        const result =
          await createCliBbSdk(
            getUrl(),
          ).experimental_coldStorage.updateSettings(update);
        if (outputJson(opts, result)) return;
        printSettings(result);
      }),
    );
}
