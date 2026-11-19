import { BRAND_CLI } from "@bb/config/brand";
import { formatDbBackupsDir } from "@bb/config/db-backups";
import {
  listDbBackups,
  listDbRestoreRollbacks,
  pruneDbBackups,
  pruneDbRestoreRollbacks,
  recoverDbBackupRestore,
  restoreDbBackup,
} from "@bb/sdk/node-admin";
import type { Command } from "commander";
import { action } from "../action.js";
import { outputJson } from "../command-result.js";

interface DbBackupsOptions {
  force?: boolean;
  includePinned?: boolean;
  includeRollbacks?: boolean;
  json?: boolean;
}

function jsonOptions(command: Command): DbBackupsOptions {
  return { json: command.optsWithGlobals<DbBackupsOptions>().json === true };
}

function formatNoBackups(dataDir: string): string {
  return `No database backups in ${formatDbBackupsDir(dataDir)}.`;
}

function formatBackupSize(sizeBytes: number): string {
  return `${(sizeBytes / 1e9).toFixed(2)} GB`;
}

export function registerDbBackupCommands(
  maintenance: Command,
  resolveDataDir: (command: Command) => string,
): void {
  const dbBackups = maintenance
    .command("db-backups")
    .description(
      "List, prune, restore, or recover the database copies taken before migrations",
    );

  dbBackups
    .command("list")
    .description(
      "List database backups with name, size, date, kind, and format",
    )
    .option("--json", "Output JSON")
    .action(
      action(async (options: DbBackupsOptions, command: Command) => {
        const dataDir = resolveDataDir(command);
        const entries = [
          ...listDbBackups(dataDir).map((entry) => ({
            createdAt: entry.createdAt.toISOString(),
            format: entry.format,
            kind: entry.kind,
            name: entry.name,
            path: entry.path,
            sizeBytes: entry.sizeBytes,
          })),
          ...listDbRestoreRollbacks(dataDir).map((entry) => ({
            createdAt: entry.createdAt.toISOString(),
            kind: entry.kind,
            name: entry.name,
            path: entry.path,
            sizeBytes: entry.sizeBytes,
          })),
        ];
        if (outputJson(jsonOptions(command), entries)) return;
        if (entries.length === 0) {
          console.log(formatNoBackups(dataDir));
          return;
        }
        for (const entry of entries) {
          console.log(
            `${entry.name}  ${formatBackupSize(entry.sizeBytes)}  ${entry.createdAt}  ${entry.kind}${"format" in entry ? `  ${entry.format}` : ""}`,
          );
        }
      }),
    );

  dbBackups
    .command("prune")
    .description("Delete rolling database backups")
    .option("--include-pinned", "Also delete the pinned bb-pre-vbb copy")
    .option(
      "--include-rollbacks",
      "Also delete the db-restore-rollback-* copies that restores keep",
    )
    .option("--json", "Output JSON")
    .action(
      action(async (options: DbBackupsOptions, command: Command) => {
        const dataDir = resolveDataDir(command);
        const removed: { kind: string; name: string }[] = pruneDbBackups(
          dataDir,
          {
            includePinned: options.includePinned === true,
          },
        ).map((entry) => ({ kind: entry.kind, name: entry.name }));
        if (options.includeRollbacks === true) {
          removed.push(
            ...pruneDbRestoreRollbacks(dataDir).map((entry) => ({
              kind: entry.kind,
              name: entry.name,
            })),
          );
        }
        if (outputJson(jsonOptions(command), removed)) return;
        if (removed.length === 0) {
          const remaining = listDbBackups(dataDir);
          console.log(
            remaining.length === 0
              ? formatNoBackups(dataDir)
              : `No rolling database backups to delete. The pinned copy ${remaining.map((entry) => entry.name).join(", ")} remains; add --include-pinned to delete it.`,
          );
          return;
        }
        for (const entry of removed) {
          console.log(`Deleted ${entry.name}`);
        }
      }),
    );

  dbBackups
    .command("restore")
    .description(
      "Restore a database backup into a stopped data directory; the current data is kept as a rollback",
    )
    .argument("<name>", "Backup name from db-backups list")
    .option("--json", "Output JSON")
    .action(
      action(
        async (name: string, options: DbBackupsOptions, command: Command) => {
          const dataDir = resolveDataDir(command);
          const result = await restoreDbBackup(dataDir, name);
          if (outputJson(jsonOptions(command), result)) return;
          console.log(
            `Restored ${result.name} (${result.format}) into ${dataDir}, including ${String(result.coldFileCount)} cold history file(s).`,
          );
          for (const gap of result.missingColdFiles) {
            console.log(
              `This backup has no cold history for thread ${gap.threadId} (${gap.path} was ${gap.reason === "digest_mismatch" ? "damaged" : "lost"} when it was taken). That thread's history cannot be restored; delete the thread or keep it as it is.`,
            );
          }
          if (result.rollbackPath !== null) {
            console.log(
              `Threads that you deleted after ${result.name} was taken are back, with their cold history.`,
            );
            console.log(
              `The previous database and cold history are in ${result.rollbackPath}. ${BRAND_CLI} maintenance db-backups list shows it, and ${BRAND_CLI} maintenance db-backups prune --include-rollbacks removes it.`,
            );
          }
        },
      ),
    );

  dbBackups
    .command("recover")
    .description(
      "Undo an interrupted database backup restore; refuses while the restore runs",
    )
    .option(
      "--force",
      "Recover even when the identity of the restoring process cannot be checked",
    )
    .option("--json", "Output JSON")
    .action(
      action(async (options: DbBackupsOptions, command: Command) => {
        const dataDir = resolveDataDir(command);
        const result = await recoverDbBackupRestore(dataDir, {
          force: options.force === true,
        });
        if (
          outputJson(
            jsonOptions(command),
            result === null
              ? { recovered: false }
              : { recovered: true, ...result },
          )
        )
          return;
        if (result === null) {
          console.log(`No interrupted restore to recover in ${dataDir}.`);
          return;
        }
        if (result.identity === "unknown") {
          console.log(
            `The identity of pid ${String(result.pid)} could not be checked; --force treated it as a restore that is no longer running.`,
          );
        }
        console.log(
          result.phase === "swapping"
            ? `Recovered the interrupted restore of ${result.name}: put back ${result.restored.join(", ") || "nothing"} from ${result.rollbackPath} and removed ${result.removed.join(", ") || "nothing"} that the restore had installed.`
            : `Recovered the interrupted restore of ${result.name}: removed its staging copy. The data directory was not changed.`,
        );
      }),
    );
}
