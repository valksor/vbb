import { useQueryClient } from "@tanstack/react-query";
import { useId, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import type { ColdStorageSettingsUpdate } from "@bb/server-contract";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb/shared-ui/select";
import { Switch } from "@bb/shared-ui/switch";
import { formatByteSize } from "@bb/shared-ui/lib/format-byte-size";
import {
  SettingsBadge,
  SettingsWithControl,
} from "@/components/ui/settings-section";
import {
  useIsColdStorageSavePending,
  useUpdateColdStorageSettings,
} from "@/hooks/mutations/cold-storage-settings.fork";
import { useColdStorageStatus } from "@/hooks/queries/cold-storage-status.fork";
import { resolveThread } from "@/lib/cached-thread";
import { pluralize } from "@/lib/pluralize";
import { getThreadLocationPath } from "@/lib/route-paths";

const SWITCH_LABEL = "Move archived history to cold storage";
const RETENTION_LABEL = "Move archived history after";
const COLD_PRESETS = [1, 3, 7, 14, 30, 60, 90, 180, 365];
const FAILURE_LABELS = {
  database_error: "Database error",
  insufficient_space: "Not enough disk space",
  io_error: "Disk error",
  unknown: "Unknown error",
} as const;
const AUTO_VACUUM_LABELS = {
  full: "Full",
  incremental: "Incremental",
  none: "Off",
} as const;

function duration(days: number): string {
  if (days % 365 === 0) return days === 365 ? "1 year" : `${days / 365} years`;
  if (days % 7 === 0 && days <= 28) {
    return days === 7 ? "1 week" : `${days / 7} weeks`;
  }
  return days === 1 ? "1 day" : `${days} days`;
}

function until(timestamp: number): string {
  const minutes = Math.max(1, Math.round((timestamp - Date.now()) / 60_000));
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `in ${hours}h` : `in ${Math.round(hours / 24)}d`;
}

function retryText(timestamp: number): string {
  return timestamp > Date.now() ? `retry ${until(timestamp)}` : "retry pending";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function StatusRow({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-2 first:pt-0 last:pb-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-right text-xs">{children}</dd>
    </div>
  );
}

export function ColdStorageSettings() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const eligibleId = useId();
  const status = useColdStorageStatus();
  const update = useUpdateColdStorageSettings();
  const savePending = useIsColdStorageSavePending();
  const data = status.data;
  const failure = data?.lastFailure ?? null;

  const save = (label: string, settings: ColdStorageSettingsUpdate) => {
    update.mutate({ label, update: settings });
  };

  const openFailedThread = (threadId: string) => {
    void resolveThread(queryClient, threadId).then(
      (thread) =>
        navigate(getThreadLocationPath({ projectId: thread.projectId, threadId })),
      () => navigate(`/threads/${threadId}`),
    );
  };

  const presets =
    data === undefined ||
    data.moveAfterDays === null ||
    COLD_PRESETS.includes(data.moveAfterDays)
      ? COLD_PRESETS
      : [...COLD_PRESETS, data.moveAfterDays].sort((a, b) => a - b);

  return (
    <section className="space-y-3">
      <div>
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            Cold storage
          </h3>
          {data === undefined ? null : (
            <SettingsBadge>{data.enabled ? "On" : "Off"}</SettingsBadge>
          )}
        </div>
        <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">
          Move the stored history of archived threads out of the main database.
          Changes save automatically.
        </p>
      </div>
      <div className="space-y-4 rounded-lg border border-border bg-card px-4 py-3.5">
        <SettingsWithControl
          label={SWITCH_LABEL}
          description={
            <>
              Cold history stays available indefinitely and opens automatically
              when it is read.
              <span id={eligibleId} className="mt-1 block text-foreground">
                {data === undefined
                  ? null
                  : data.eligibleCount === 0
                    ? "No archived threads are ready to move."
                    : `${pluralize(data.eligibleCount, "archived thread")} ${data.eligibleCount === 1 ? "is" : "are"} ready to move${data.enabled ? "." : " once this is on."}`}
              </span>
            </>
          }
        >
          {data === undefined ? null : (
            <Switch
              aria-describedby={eligibleId}
              aria-label={SWITCH_LABEL}
              checked={data.enabled}
              disabled={savePending}
              onCheckedChange={(enabled) => save(SWITCH_LABEL, { enabled })}
            />
          )}
        </SettingsWithControl>
        <SettingsWithControl
          label={RETENTION_LABEL}
          description="Counted from archiving or the last time the history was read."
        >
          <Select
            disabled={data === undefined || savePending}
            value={
              data === undefined
                ? ""
                : data.moveAfterDays === null
                  ? "never"
                  : String(data.moveAfterDays)
            }
            onValueChange={(next) =>
              save(RETENTION_LABEL, {
                moveAfterDays: next === "never" ? null : Number(next),
              })
            }
          >
            <SelectTrigger
              aria-label={RETENTION_LABEL}
              className="h-8 w-40 shrink-0"
            >
              <SelectValue
                placeholder={status.isError ? "Unavailable" : "Loading…"}
              />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="never">Never</SelectItem>
              {presets.map((days) => (
                <SelectItem key={days} value={String(days)}>
                  After {duration(days)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsWithControl>
        {data === undefined ? (
          <p className="text-xs text-muted-foreground">
            {status.isError
              ? `Couldn’t load cold storage status · ${errorMessage(status.error)}`
              : "Loading cold storage status…"}
          </p>
        ) : (
          <>
            <dl className="divide-y divide-border border-t border-border pt-3">
              <StatusRow label="Due now (excluding retries waiting)">
                {pluralize(data.pendingMoveCount, "thread")}
              </StatusRow>
              <StatusRow label="In cold storage">
                {pluralize(data.coldThreadCount, "thread")}
              </StatusRow>
              <StatusRow label="Last failure">
                {failure === null ? (
                  "None"
                ) : (
                  <>
                    {FAILURE_LABELS[failure.category]} · thread{" "}
                    <button
                      type="button"
                      className="hover:text-foreground hover:underline"
                      onClick={() => openFailedThread(failure.threadId)}
                    >
                      {failure.threadId}
                    </button>
                    {` · attempt ${failure.attempts}`}
                    {data.nextRetryAt === null
                      ? ""
                      : ` · ${retryText(data.nextRetryAt)}`}
                  </>
                )}
              </StatusRow>
              <StatusRow label="History moved">
                {formatByteSize(data.movedBytes)}
              </StatusRow>
              <StatusRow label="History restored">
                {formatByteSize(data.restoredBytes)}
              </StatusRow>
              <StatusRow label="Returned to disk">
                {formatByteSize(data.returnedBytes)}
              </StatusRow>
              <StatusRow label="Database file">
                {formatByteSize(data.storage.databaseBytes)}
              </StatusRow>
              <StatusRow label="Database write-ahead log">
                {formatByteSize(data.storage.databaseWalBytes)}
              </StatusRow>
              <StatusRow label="Reusable database pages">
                {formatByteSize(data.storage.databaseFreelistBytes)}
              </StatusRow>
              <StatusRow label="Cold archive files">
                {`${pluralize(data.storage.liveColdArchiveFiles, "file")} · ${formatByteSize(data.storage.liveColdArchiveBytes)}`}
              </StatusRow>
              <StatusRow label="Obsolete files awaiting deletion">
                {`${pluralize(data.storage.obsoleteColdArchiveFiles, "file")} · ${formatByteSize(data.storage.obsoleteColdArchiveBytes)}`}
              </StatusRow>
              <StatusRow label="Database auto vacuum">
                {AUTO_VACUUM_LABELS[data.autoVacuumMode]}
              </StatusRow>
            </dl>
            {data.autoVacuumMode === "none" ? (
              <p
                role="note"
                className="text-xs leading-snug text-subtle-foreground"
              >
                Moving history frees reusable pages but does not shrink the
                database file. Shrinking it needs a VACUUM of the stopped
                database after a checked backup.
              </p>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
