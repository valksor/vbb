import { formatDbBackupsDir } from "@bb/config/db-backups";
import { listDbBackups, pruneDbBackups } from "@bb/sdk/node-admin";
import type { Command } from "commander";
import { action } from "../action.js";
import { outputJson } from "./helpers.js";

interface DbBackupsOptions {
  includePinned?: boolean;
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
    .description("List or prune the database copies taken before migrations");

  dbBackups
    .command("list")
    .description(
      "List database backups with name, size, date, kind, and format",
    )
    .option("--json", "Output JSON")
    .action(
      action(async (options: DbBackupsOptions, command: Command) => {
        const dataDir = resolveDataDir(command);
        const entries = listDbBackups(dataDir).map((entry) => ({
          createdAt: entry.createdAt.toISOString(),
          format: entry.format,
          kind: entry.kind,
          name: entry.name,
          path: entry.path,
          sizeBytes: entry.sizeBytes,
        }));
        if (outputJson(jsonOptions(command), entries)) return;
        if (entries.length === 0) {
          console.log(formatNoBackups(dataDir));
          return;
        }
        for (const entry of entries) {
          console.log(
            `${entry.name}  ${formatBackupSize(entry.sizeBytes)}  ${entry.createdAt}  ${entry.kind}  ${entry.format}`,
          );
        }
      }),
    );

  dbBackups
    .command("prune")
    .description("Delete rolling database backups")
    .option("--include-pinned", "Also delete the pinned bb-pre-vbb copy")
    .option("--json", "Output JSON")
    .action(
      action(async (options: DbBackupsOptions, command: Command) => {
        const dataDir = resolveDataDir(command);
        const removed = pruneDbBackups(dataDir, {
          includePinned: options.includePinned === true,
        }).map((entry) => ({ kind: entry.kind, name: entry.name }));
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
}
