import { Command } from "commander";
import type { ThreadHistoryRestoreProgress } from "@bb/sdk";
import type { ThreadHistoryRestoreResponse } from "@bb/server-contract";
import { action } from "../../action.js";
import { createCliBbSdk } from "../../client.js";
import { outputJson } from "../../command-result.js";

export function describeHistoryRestore(
  result: ThreadHistoryRestoreResponse,
): string {
  return result.state === "ready"
    ? "History is ready."
    : `History restore is running: ${result.processedRows} of ${result.totalRows} rows.`;
}

export function describeHistoryRestoreProgress(
  progress: ThreadHistoryRestoreProgress,
): string {
  switch (progress.stage) {
    case "busy":
      return "Waiting for another thread's history restore to finish...";
    case "not_loaded":
      return "Waiting for the history to load from cold storage...";
    case "restoring":
      return progress.processedRows === null || progress.totalRows === null
        ? "Restoring history..."
        : `Restoring history: ${progress.processedRows} of ${progress.totalRows} rows...`;
  }
}

export function createHistoryRestoreProgressPrinter(): (
  progress: ThreadHistoryRestoreProgress,
) => void {
  let last = "";
  return (progress) => {
    const line = describeHistoryRestoreProgress(progress);
    if (line === last) return;
    last = line;
    console.error(line);
  };
}

export function registerHistoryRestoreCommand(
  history: Command,
  getUrl: () => string,
): void {
  history
    .command("restore <thread-id>")
    .description(
      "Start or retry loading a thread's history from cold storage; fails with the stored reason when it cannot be restored",
    )
    .option(
      "--wait",
      "Wait until the history is ready or the restore fails, printing progress to stderr",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (threadId: string, opts: { json?: boolean; wait?: boolean }) => {
        const result = await createCliBbSdk(getUrl()).threads.experimental_restoreHistory(
          {
            onProgress:
              opts.wait === true
                ? createHistoryRestoreProgressPrinter()
                : undefined,
            threadId,
            wait: opts.wait === true,
          },
        );
        if (outputJson(opts, result)) return;
        console.log(describeHistoryRestore(result));
      }),
    );
}
