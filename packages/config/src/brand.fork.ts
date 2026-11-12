import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export const BRAND_PRODUCT = "vbb";
export const BRAND_PRODUCT_ENV_NAME = "BB_PRODUCT";
export const BRAND_CLI = "vbb";
export const BRAND_NPM_PACKAGE = "@valksor/vbb";
export const BRAND_WORKSPACE_PACKAGE = "bb-app";
export const BRAND_PACKAGE_NAMES: readonly string[] = [
  BRAND_WORKSPACE_PACKAGE,
  BRAND_NPM_PACKAGE,
];
export const BRAND_NPX = `npx ${BRAND_NPM_PACKAGE}`;
export const BRAND_NPX_BIN = `npx -y --package ${BRAND_NPM_PACKAGE} ${BRAND_CLI}`;
export const BRAND_NPM_REGISTRY_URL = `https://registry.npmjs.org/${BRAND_NPM_PACKAGE.replace("/", "%2f")}`;
export const BRAND_POSTHOG_API_KEY = "";

export const BRAND_RUNTIME_FILE_NAME = "vbb-runtime.json";
export const BRAND_UPDATE_STATE_FILE_NAME = "vbb-update.json";
export const BRAND_UPDATE_SHIM_LOCK_FILE_NAME = "vbb-update-shim.json";
export const BRAND_DESKTOP_UPDATE_STATE_FILE_NAME = "vbb-desktop-update.json";
export const BRAND_VERSIONS_DIR_NAME = "vbb-versions";
export const BRAND_STATE_DIR_NAME = "vbb";
export const BRAND_HOST_DAEMON_RECORD_FILE_NAME = "host-daemon.json";
export const BRAND_DB_BACKUP_PROGRESS_FILE_NAME = "db-backup-progress.json";
export const BRAND_DB_BACKUP_DIR_NAME = "db-backups";
export const BRAND_MACHINE_MARKER_FILE_NAME = "vbb-machine";
export const BRAND_DAEMON_LOCK_FILE_NAME = "vbb-daemon.lock";
export const BRAND_UPDATE_PAUSE_STATE_FILE_NAME = "vbb-desktop-update-pause.json";
export const BRAND_UPDATE_PAUSE_OPERATION_PREFIX = "vbb-desktop-update-";
export const BRAND_OFFICIAL_SERVER_PORT = 38886;
export const BRAND_OFFICIAL_HOST_DAEMON_PORT = 38887;
export const BRAND_PROD_SERVER_PORT = 38986;
export const BRAND_PROD_HOST_DAEMON_PORT = 38987;

export const BRAND_CLI_LAUNCHER_MARKER =
  "Written by vbb: runs the vbb command of the vbb installed on this computer.";

export const OFFICIAL_BB_CLI_LAUNCHER_MARKER =
  "Written by bb: runs the bb command of the bb installed on this computer.";
const LAUNCHER_MARKER_SCAN_BYTES = 4096;

export const BRAND_NO_LAUNCHER_MESSAGE = `This ${BRAND_CLI} install has no app launcher here. Run \`${BRAND_NPX} <command>\` instead.`;

export const BRAND_APP_COMMAND_NAMES: readonly string[] = [
  "start",
  "stop",
  "config",
  "env",
  "client",
  "host-daemon",
];

export const BRAND_APP_USAGE_LINES: readonly string[] = [
  `${BRAND_CLI} start`,
  `${BRAND_CLI} stop`,
  `${BRAND_CLI} [--data-dir <path>] [--server-bind-host <host>] [--server-port <port>] [--host-daemon-port <port>] [--no-in-app-updates] [--bundled]`,
  `${BRAND_CLI} config list`,
  `${BRAND_CLI} config set <key> <value>`,
  `${BRAND_CLI} config unset <key>`,
  `${BRAND_CLI} config refresh`,
  `${BRAND_CLI} env list`,
  `${BRAND_CLI} env set <key> <value>`,
  `${BRAND_CLI} env unset <key>`,
  `${BRAND_CLI} client run-command <on|off>`,
  `${BRAND_CLI} client ssh-target list [--json]`,
  `${BRAND_CLI} client ssh-target set <server-origin> <ssh-target> [--host-id <id>]`,
  `${BRAND_CLI} client ssh-target remove <server-origin> [--host-id <id>]`,
  `${BRAND_CLI} host-daemon [--server-url <url>] [--host-daemon-port <port>] [--host-id <id>] [--enroll-key <key>] [--auto-update] [--supervise]`,
  `${BRAND_CLI} host-daemon join --server-url <url> [--host-daemon-port <port>] [--join-code <code> --host-id <id>] [--auto-update]`,
];

export function formatBrandAppHelp(): string {
  return `\nApp:\n${BRAND_APP_USAGE_LINES.map((line) => `  ${line}`).join("\n")}\n`;
}

export function brandCommand(rest: string): string {
  return `${BRAND_CLI} ${rest}`;
}

export function isBrandPackageName(name: unknown): name is string {
  return typeof name === "string" && BRAND_PACKAGE_NAMES.includes(name);
}

export function formatBrandStateDir(dataDir: string): string {
  return join(dataDir, BRAND_STATE_DIR_NAME);
}

function readLauncherHead(target: string): string | null {
  let descriptor: number;
  try {
    descriptor = openSync(target, "r");
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(LAUNCHER_MARKER_SCAN_BYTES);
    const length = readSync(descriptor, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, length).toString("utf8");
  } catch {
    return null;
  } finally {
    closeSync(descriptor);
  }
}

export function isVbbCliPath(target: string): boolean {
  const head = readLauncherHead(target);
  if (head === null || head.includes(OFFICIAL_BB_CLI_LAUNCHER_MARKER)) {
    return false;
  }
  const directories = new Set<string>([dirname(resolve(target))]);
  try {
    directories.add(dirname(realpathSync(target)));
  } catch {
    return false;
  }
  return [...directories].some(
    (directory) =>
      existsSync(join(directory, BRAND_CLI)) ||
      existsSync(join(directory, `${BRAND_CLI}.cmd`)),
  );
}
