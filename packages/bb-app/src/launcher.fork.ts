import {
  formatClientConfigPath,
  parseClientConfig,
  type ClientConfig,
} from "@bb/config/client-config";
import { BRAND_CLI, isVbbCliPath } from "@bb/config/brand";
import {
  createDbBackupWatcher,
  type DbBackupWatchResult,
  type DbBackupWatcherOptions,
} from "@bb/config/db-backup-progress";
import { mutateClientConfig, type BbAppStartContext } from "./launcher.js";
import {
  formatServerRefusal,
  probeServerProduct,
  recordSpawnedHostDaemon,
  ensureHostDaemonPortAvailable,
} from "./host-daemon-ownership.fork.js";
import { dim, log } from "./launcher-output.js";

const CLIENT_RUN_COMMAND_COMMAND = "run-command";

function setClientRunCommand(
  config: ClientConfig,
  runCommandEnabled: boolean,
): ClientConfig {
  return parseClientConfig({
    runCommandEnabled,
    servers: config.servers,
  });
}

export async function runForkClientCommand(
  args: { dataDir: string },
  commandArgs: string[],
): Promise<boolean> {
  if (commandArgs[0] !== CLIENT_RUN_COMMAND_COMMAND) {
    return false;
  }
  const value = commandArgs[1];
  if (commandArgs.length !== 2 || (value !== "on" && value !== "off")) {
    throw new Error(`Usage: ${BRAND_CLI} client run-command <on|off>`);
  }
  await mutateClientConfig(args.dataDir, (current) =>
    setClientRunCommand(current, value === "on"),
  );
  process.stdout.write(
    `Set run-command ${value} in ${formatClientConfigPath(args.dataDir)}\n`,
  );
  return true;
}

export type LauncherDbBackupOptions = Omit<DbBackupWatcherOptions, "dataDir">;

export function createLauncherDbBackupWatcher(args: {
  backup?: LauncherDbBackupOptions;
  dataDir?: string;
}): (() => DbBackupWatchResult) | null {
  if (args.dataDir === undefined) {
    return null;
  }
  return createDbBackupWatcher({
    onProgress: (message) => log(dim("●"), message),
    ...args.backup,
    dataDir: args.dataDir,
  });
}

export function describeForeignServerFailure(
  reason: string,
  healthUrl: string,
): string {
  const port = Number(new URL(healthUrl).port);
  return `${reason}: ${formatServerRefusal(port)}`;
}

export async function recordSpawnedDaemon(
  context: Pick<BbAppStartContext, "daemonEntry" | "dataDir">,
  pid: number | undefined,
): Promise<void> {
  await recordSpawnedHostDaemon({
    dataDir: context.dataDir,
    entryPath: context.daemonEntry,
    pid,
  });
}

export function resolveBbCliOverride(
  configured: string | undefined,
): string | null {
  return configured !== undefined && isVbbCliPath(configured)
    ? configured
    : null;
}

export async function refuseWhenPortsHeldByOthers(args: {
  context: Pick<BbAppStartContext, "daemonPort" | "dataDir" | "serverPort">;
  serverListenerUrl: string;
}): Promise<boolean> {
  const probe = await probeServerProduct(`${args.serverListenerUrl}/health`);
  if (probe === "incompatible") {
    process.stderr.write(`${formatServerRefusal(args.context.serverPort)}\n`);
    process.exitCode = 1;
    return true;
  }
  if (probe === "vbb") {
    return false;
  }
  const check = await ensureHostDaemonPortAvailable({
    dataDir: args.context.dataDir,
    port: args.context.daemonPort,
  });
  if (check.kind === "refused") {
    process.stderr.write(`${check.message}\n`);
    process.exitCode = 1;
    return true;
  }
  return false;
}
