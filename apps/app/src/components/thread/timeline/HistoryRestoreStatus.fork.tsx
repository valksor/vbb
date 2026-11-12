import { Button } from "@bb/shared-ui/button";
import { useState } from "react";
import type { HistoryRestoreState } from "@/lib/history-restore.fork";

interface HistoryRestoreStatusProps {
  className?: string;
  onRetry?: () => Promise<void> | void;
  state: HistoryRestoreState;
}

const RETRY_FAILED_MESSAGE =
  "The retry could not be started. Try again in a moment.";
const PERMANENT_FAILURE_NOTE =
  "The archived history is kept, but it cannot be restored.";

function pendingLabel(
  state: Extract<HistoryRestoreState, { kind: "pending" }>,
): string {
  if (state.stage === "busy") {
    return "Waiting for another history to finish restoring…";
  }
  if (state.stage === "not_loaded") return "Preparing this thread's history…";
  return "Restoring this thread's history…";
}

export function HistoryRestoreStatus({
  className,
  onRetry,
  state,
}: HistoryRestoreStatusProps) {
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const containerClassName = className ?? "mx-2 mt-4 space-y-2 text-sm";
  if (state.kind === "pending") {
    const progress =
      state.totalRows !== null &&
      state.totalRows > 0 &&
      state.processedRows !== null
        ? Math.min(1, state.processedRows / state.totalRows)
        : null;
    return (
      <div className={containerClassName}>
        <p
          role="status"
          aria-label="Restoring history"
          className="text-muted-foreground"
        >
          {pendingLabel(state)}
        </p>
        <div
          role="progressbar"
          aria-label="History restore progress"
          aria-valuemin={0}
          aria-valuemax={100}
          {...(progress === null
            ? {}
            : { "aria-valuenow": Math.round(progress * 100) })}
          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        >
          {progress === null ? (
            <div className="h-full w-1/3 animate-indeterminate-progress rounded-full bg-primary" />
          ) : (
            <div
              className="h-full rounded-full bg-primary transition-[width]"
              style={{ width: `${Math.round(progress * 100)}%` }}
            />
          )}
        </div>
        {progress === null ? null : (
          <p className="text-xs text-muted-foreground">
            {state.processedRows} of {state.totalRows} rows
          </p>
        )}
      </div>
    );
  }
  const retry = async () => {
    if (onRetry === undefined) return;
    setRetrying(true);
    setRetryError(null);
    try {
      await onRetry();
    } catch {
      setRetryError(RETRY_FAILED_MESSAGE);
    } finally {
      setRetrying(false);
    }
  };
  return (
    <div role="alert" className={containerClassName}>
      <p className="text-destructive">{state.message}</p>
      {state.permanent ? (
        <p className="text-muted-foreground">{PERMANENT_FAILURE_NOTE}</p>
      ) : null}
      {retryError === null ? null : (
        <p className="text-destructive">{retryError}</p>
      )}
      {onRetry === undefined || state.permanent ? null : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={retrying}
          onClick={() => {
            void retry();
          }}
        >
          Retry
        </Button>
      )}
    </div>
  );
}
