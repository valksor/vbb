import {
  createDbBackupWatcher,
  type DbBackupWatcherOptions,
  type DbBackupWatchResult,
} from "@bb/config/db-backup-progress";
import {
  ensureHostDaemonPortAvailable,
  formatServerRefusal,
  type HostDaemonPortDeps,
} from "../../../packages/bb-app/src/host-daemon-ownership.fork.js";
import { NOT_VBB_PROBE_REASON } from "./server-probe.js";

interface DesktopStartupGuardArgs {
  daemonPort: number | null;
  dataDir: string | null;
  deps?: HostDaemonPortDeps;
}

type DesktopDbBackupWatcherArgs = Omit<DbBackupWatcherOptions, "dataDir"> & {
  dataDir: string | null;
};

interface PortConflictMessage {
  details: string;
  title: string;
}

export function formatDesktopPortConflict(
  serverUrl: string,
  reason: string,
): PortConflictMessage {
  const port = Number(new URL(serverUrl).port);
  if (reason !== NOT_VBB_PROBE_REASON) {
    return {
      details: `Port ${serverUrl} is already in use, but it is not a compatible vbb server: ${reason}.`,
      title: "Port conflict",
    };
  }
  return {
    details: `${formatServerRefusal(port)} ${reason}.`,
    title: `Quit official bb first (port ${String(port)})`,
  };
}

export async function refuseWhenDaemonPortHeldByOthers(
  args: DesktopStartupGuardArgs,
): Promise<PortConflictMessage | null> {
  if (args.dataDir === null || args.daemonPort === null) {
    return null;
  }
  const check = await ensureHostDaemonPortAvailable({
    dataDir: args.dataDir,
    port: args.daemonPort,
    ...(args.deps === undefined ? {} : { deps: args.deps }),
  });
  return check.kind === "refused"
    ? { details: check.message, title: "Quit official bb first" }
    : null;
}

export function createDesktopDbBackupWatcher(
  args: DesktopDbBackupWatcherArgs,
): (() => DbBackupWatchResult) | undefined {
  const { dataDir, ...options } = args;
  return dataDir === null
    ? undefined
    : createDbBackupWatcher({ ...options, dataDir });
}
