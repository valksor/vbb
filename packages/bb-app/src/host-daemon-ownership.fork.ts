import { execHostFile, readProcessIdentity } from "@bb/process-utils";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { connect } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import {
  BRAND_CLI,
  BRAND_HOST_DAEMON_RECORD_FILE_NAME,
  BRAND_PRODUCT,
  formatBrandStateDir,
} from "@bb/config/brand";
import {
  readBbAppRuntimeFile,
  type BbAppRuntimeFile,
} from "@bb/config/app-runtime-file";
import { findMachineServiceFile } from "@bb/config/machine-service";
import { hasMachineServiceProductMarker } from "@bb/config/machine-service-fork";
import {
  isProcessRunning,
  stopVerifiedProcess,
} from "@bb/config/verified-process-stop";
import { readServerMovedFile } from "@bb/server-archive";

const PORT_CONNECT_TIMEOUT_MS = 1_000;
const HEALTH_PROBE_TIMEOUT_MS = 1_000;
const STOP_TIMEOUT_MS = 15_000;
const STOP_KILL_TIMEOUT_MS = 3_000;

const hostDaemonRecordSchema = z
  .object({
    entryPath: z.string().min(1),
    launcherPid: z.number().int().positive(),
    pid: z.number().int().positive(),
    startedAt: z.string().min(1),
  })
  .strict();
export type HostDaemonRecord = z.infer<typeof hostDaemonRecordSchema>;

export type ServerProbeResult = "incompatible" | "none" | "vbb";

export type HostDaemonPortCheck =
  | { kind: "free" }
  | { kind: "live-launcher"; pid: number }
  | { kind: "refused"; message: string; pid: number | null }
  | { kind: "stopped-own" };

export interface HostDaemonPortDeps {
  findPortHolderPid: (port: number) => Promise<number | null>;
  hasMovedMachineService?: (dataDir: string) => Promise<boolean>;
  isPortHeld: (port: number) => Promise<boolean>;
  isProcessRunning?: (pid: number) => boolean;
  platform: NodeJS.Platform;
  readRuntimeFile?: (dataDir: string) => Promise<BbAppRuntimeFile | null>;
  stopVerified: typeof stopVerifiedProcess;
}

export function formatServerRefusal(
  serverPort: number,
  platform: NodeJS.Platform = process.platform,
): string {
  const port = String(serverPort);
  const lookup =
    platform === "win32"
      ? `Get-NetTCPConnection -LocalPort ${port}`
      : `lsof -nP -iTCP:${port} -sTCP:LISTEN`;
  return `Another process on port ${port} is not a ${BRAND_CLI} server (find it with \`${lookup}\`). Stop it first.`;
}

export function formatHostDaemonRecordPath(dataDir: string): string {
  return join(formatBrandStateDir(dataDir), BRAND_HOST_DAEMON_RECORD_FILE_NAME);
}

export async function readHostDaemonRecord(
  dataDir: string,
): Promise<HostDaemonRecord | null> {
  try {
    return hostDaemonRecordSchema.parse(
      JSON.parse(await readFile(formatHostDaemonRecordPath(dataDir), "utf8")),
    );
  } catch {
    return null;
  }
}

export async function clearHostDaemonRecord(dataDir: string): Promise<void> {
  await rm(formatHostDaemonRecordPath(dataDir), { force: true });
}

export async function recordSpawnedHostDaemon(args: {
  dataDir: string;
  entryPath: string;
  launcherPid?: number;
  pid: number | undefined;
  readIdentity?: typeof readProcessIdentity;
}): Promise<void> {
  await clearHostDaemonRecord(args.dataDir);
  if (args.pid === undefined) {
    return;
  }
  const identity = await (args.readIdentity ?? readProcessIdentity)(args.pid);
  if (identity === null || identity.startedAt === null) {
    return;
  }
  const record: HostDaemonRecord = {
    entryPath: args.entryPath,
    launcherPid: args.launcherPid ?? process.pid,
    pid: args.pid,
    startedAt: new Date(identity.startedAt).toISOString(),
  };
  await mkdir(formatBrandStateDir(args.dataDir), { recursive: true });
  await writeFile(
    formatHostDaemonRecordPath(args.dataDir),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

export async function probeServerProduct(
  healthUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ServerProbeResult> {
  let response: Response;
  try {
    response = await fetchImpl(healthUrl, {
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    });
  } catch {
    return "none";
  }
  try {
    const body: unknown = await response.json();
    return typeof body === "object" &&
      body !== null &&
      "product" in body &&
      body.product === BRAND_PRODUCT
      ? "vbb"
      : "incompatible";
  } catch {
    return "incompatible";
  }
}

export function isTcpPortHeld(
  port: number,
  host = "127.0.0.1",
): Promise<boolean> {
  return new Promise((resolveHeld) => {
    const socket = connect({ host, port });
    const settle = (held: boolean): void => {
      socket.destroy();
      resolveHeld(held);
    };
    socket.setTimeout(PORT_CONNECT_TIMEOUT_MS, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });
}

export async function findListeningPid(
  port: number,
  platform: NodeJS.Platform = process.platform,
): Promise<number | null> {
  try {
    if (platform === "win32") {
      const { stdout } = await execHostFile("netstat", ["-ano", "-p", "tcp"], {
        timeout: 10_000,
      });
      for (const line of stdout.split(/\r?\n/u)) {
        const match = new RegExp(
          `^\\s*TCP\\s+\\S+:${String(port)}\\s+\\S+\\s+LISTENING\\s+(\\d+)\\s*$`,
          "u",
        ).exec(line);
        if (match?.[1] !== undefined) {
          return Number(match[1]);
        }
      }
      return null;
    }
    const { stdout } = await execHostFile(
      "lsof",
      ["-nP", `-iTCP:${String(port)}`, "-sTCP:LISTEN", "-Fp"],
      { timeout: 10_000 },
    );
    const match = /^p(\d+)$/mu.exec(stdout);
    return match?.[1] === undefined ? null : Number(match[1]);
  } catch {
    return null;
  }
}

export function formatHostDaemonRefusal(args: {
  pid: number | null;
  platform: NodeJS.Platform;
  port: number;
}): string {
  const port = String(args.port);
  const tail = `Stop that process, then start ${BRAND_CLI} again.`;
  const prefix = `A host daemon that ${BRAND_CLI} did not start is running on port ${port}`;
  if (args.platform === "win32") {
    const lookup = `Get-NetTCPConnection -LocalPort ${port}`;
    return args.pid === null
      ? `${prefix} (see \`${lookup}\`). ${tail}`
      : `${prefix} (PID ${String(args.pid)}; see \`${lookup}\`, stop it with \`Stop-Process -Id ${String(args.pid)}\`). ${tail}`;
  }
  const lookup = `lsof -nP -iTCP:${port} -sTCP:LISTEN`;
  return args.pid === null
    ? `${prefix} (see \`${lookup}\`). ${tail}`
    : `${prefix} (PID ${String(args.pid)}; see \`${lookup}\`). ${tail}`;
}

export async function hasMovedMachineService(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
): Promise<boolean> {
  if ((await readServerMovedFile(dataDir)) === null) {
    return false;
  }
  const serviceFile = await findMachineServiceFile({
    dataDir,
    homeDir,
    platform,
  });
  if (serviceFile === null) {
    return false;
  }
  return hasMachineServiceProductMarker(await readFile(serviceFile, "utf8"));
}

export function formatHostDaemonLauncherRefusal(args: {
  launcherPid: number;
  port: number;
}): string {
  return `The host daemon on port ${String(args.port)} belongs to a ${BRAND_CLI} process that is still running (PID ${String(args.launcherPid)}). Stop that ${BRAND_CLI} first, then start ${BRAND_CLI} again.`;
}

export function defaultHostDaemonPortDeps(): HostDaemonPortDeps {
  return {
    findPortHolderPid: (port) => findListeningPid(port),
    isPortHeld: (port) => isTcpPortHeld(port),
    platform: process.platform,
    stopVerified: stopVerifiedProcess,
  };
}

export async function ensureHostDaemonPortAvailable(args: {
  dataDir: string;
  deps?: HostDaemonPortDeps;
  port: number;
}): Promise<HostDaemonPortCheck> {
  const deps = args.deps ?? defaultHostDaemonPortDeps();
  if (!(await deps.isPortHeld(args.port))) {
    return { kind: "free" };
  }
  if (
    await (deps.hasMovedMachineService ?? hasMovedMachineService)(args.dataDir)
  ) {
    return { kind: "free" };
  }
  const holderPid = await deps.findPortHolderPid(args.port);
  const refuse = (): HostDaemonPortCheck => ({
    kind: "refused",
    message: formatHostDaemonRefusal({
      pid: holderPid,
      platform: deps.platform,
      port: args.port,
    }),
    pid: holderPid,
  });
  const isRunning = deps.isProcessRunning ?? isProcessRunning;
  const runtime = await (deps.readRuntimeFile ?? readBbAppRuntimeFile)(
    args.dataDir,
  );
  if (
    runtime !== null &&
    runtime.pid !== process.pid &&
    isRunning(runtime.pid)
  ) {
    return { kind: "live-launcher", pid: runtime.pid };
  }
  const record = await readHostDaemonRecord(args.dataDir);
  if (record === null || holderPid === null || holderPid !== record.pid) {
    return refuse();
  }
  if (record.launcherPid !== process.pid && isRunning(record.launcherPid)) {
    return {
      kind: "refused",
      message: formatHostDaemonLauncherRefusal({
        launcherPid: record.launcherPid,
        port: args.port,
      }),
      pid: holderPid,
    };
  }
  const result = await deps.stopVerified({
    killTimeoutMs: STOP_KILL_TIMEOUT_MS,
    pid: record.pid,
    signal: "SIGTERM",
    startedAt: record.startedAt,
    timeoutMs: STOP_TIMEOUT_MS,
    verifyTokens: [record.entryPath],
  });
  if (result.kind === "stopped") {
    await clearHostDaemonRecord(args.dataDir);
    return { kind: "stopped-own" };
  }
  return refuse();
}
