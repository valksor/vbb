import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import {
  createServer as createTcpServer,
  type Server as TcpServer,
} from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeBbAppRuntimeFile } from "@bb/config/app-runtime-file";
import {
  clearDbBackupRestoring,
  readOwnDbBackupRestoreOwner,
  writeDbBackupRestoring,
} from "@bb/config/db-backups";
import {
  isProcessRunning,
  stopVerifiedProcess,
  type VerifiedProcessOps,
} from "@bb/config/verified-process-stop";
import { writeServerMovedFile, type ServerMovedFile } from "@bb/server-archive";
import {
  ensureHostDaemonPortAvailable,
  formatHostDaemonRefusal,
  formatHostDaemonRecordPath,
  formatServerRefusal,
  hasMovedMachineService,
  probeServerProduct,
  readHostDaemonRecord,
  recordSpawnedHostDaemon,
  type HostDaemonPortDeps,
} from "../src/host-daemon-ownership.fork.js";
import { refuseWhenPortsHeldByOthers } from "../src/launcher.fork.js";

const tempDirs: string[] = [];
const servers: Server[] = [];
const tcpServers: TcpServer[] = [];
const children: ChildProcess[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vbb-ownership-"));
  tempDirs.push(dir);
  return dir;
}

async function listen(body: unknown): Promise<{ port: number }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected a TCP listener");
  }
  return { port: address.port };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
  }
  for (const server of tcpServers.splice(0)) {
    server.close();
  }
  process.exitCode = undefined;
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) =>
      server.close(() => resolveClose()),
    );
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { force: true, recursive: true });
  }
});

const ENTRY = "/opt/vbb/host-daemon/dist/daemon-bundle.mjs";

async function writeRecord(dataDir: string, pid: number): Promise<void> {
  await recordSpawnedHostDaemon({
    dataDir,
    entryPath: ENTRY,
    pid,
    readIdentity: async () => ({
      command: `node ${ENTRY}`,
      startedAt: Date.now(),
    }),
  });
}

function depsFor(overrides: Partial<HostDaemonPortDeps>): HostDaemonPortDeps {
  return {
    findPortHolderPid: async () => null,
    isPortHeld: async () => true,
    platform: "darwin",
    stopVerified: vi.fn(async () => ({ kind: "not-running" as const })),
    ...overrides,
  };
}

function processOps(
  identity: { command: string | null; startedAt: number | null } | null,
) {
  const kill = vi.fn();
  const ops: VerifiedProcessOps = {
    isRunning: () => true,
    kill,
    readIdentity: async () => identity,
    waitForExit: async () => true,
  };
  return { kill, ops };
}

describe("server product probe", () => {
  it("tells no server, a vbb server, and another server apart", async () => {
    const vbb = await listen({ ok: true, product: "vbb" });
    const official = await listen({ ok: true });
    const other = await listen({ ok: true, product: "bb" });
    const unreachable = await listen({});
    servers.at(-1)?.close();

    expect(
      await probeServerProduct(`http://127.0.0.1:${vbb.port}/health`),
    ).toBe("vbb");
    expect(
      await probeServerProduct(`http://127.0.0.1:${official.port}/health`),
    ).toBe("incompatible");
    expect(
      await probeServerProduct(`http://127.0.0.1:${other.port}/health`),
    ).toBe("incompatible");
    expect(
      await probeServerProduct(`http://127.0.0.1:${unreachable.port}/health`),
    ).toBe("none");
  });
});

describe("host daemon port ownership", () => {
  it("does nothing when the port is free", async () => {
    const dataDir = await tempDir();
    const stopVerified = vi.fn();
    const result = await ensureHostDaemonPortAvailable({
      dataDir,
      deps: depsFor({ isPortHeld: async () => false, stopVerified }),
      port: 38887,
    });
    expect(result).toEqual({ kind: "free" });
    expect(stopVerified).not.toHaveBeenCalled();
  });

  it("records pid, absolute entry path, and the identity start time", async () => {
    const dataDir = await tempDir();
    const startedAt = Date.UTC(2026, 5, 1, 12, 0, 0);
    await recordSpawnedHostDaemon({
      dataDir,
      entryPath: ENTRY,
      pid: 4242,
      readIdentity: async () => ({ command: "node", startedAt }),
    });
    expect(await readHostDaemonRecord(dataDir)).toEqual({
      entryPath: ENTRY,
      launcherPid: process.pid,
      pid: 4242,
      startedAt: "2026-06-01T12:00:00.000Z",
    });
    await recordSpawnedHostDaemon({
      dataDir,
      entryPath: ENTRY,
      pid: 4242,
      readIdentity: async () => null,
    });
    expect(await readHostDaemonRecord(dataDir)).toBeNull();
  });

  it("stops its own leftover daemon through stopVerifiedProcess with only the absolute entry path", async () => {
    const dataDir = await tempDir();
    await writeRecord(dataDir, 4242);
    const stopVerified = vi.fn(async () => ({
      kind: "stopped" as const,
      usedKill: false,
    }));

    const result = await ensureHostDaemonPortAvailable({
      dataDir,
      deps: depsFor({ findPortHolderPid: async () => 4242, stopVerified }),
      port: 38887,
    });

    expect(result).toEqual({ kind: "stopped-own" });
    expect(stopVerified).toHaveBeenCalledWith(
      expect.objectContaining({
        pid: 4242,
        signal: "SIGTERM",
        verifyTokens: [ENTRY],
      }),
    );
    expect(await readHostDaemonRecord(dataDir)).toBeNull();
  });

  it("refuses without signalling when another process holds the port", async () => {
    const dataDir = await tempDir();
    await writeRecord(dataDir, 4242);
    const stopVerified = vi.fn();

    const result = await ensureHostDaemonPortAvailable({
      dataDir,
      deps: depsFor({ findPortHolderPid: async () => 9001, stopVerified }),
      port: 38887,
    });

    expect(result).toEqual({
      kind: "refused",
      message:
        "A host daemon that vbb did not start is running on port 38887 (PID 9001; see `lsof -nP -iTCP:38887 -sTCP:LISTEN`). Stop that process, then start vbb again.",
      pid: 9001,
    });
    expect(stopVerified).not.toHaveBeenCalled();
    expect(await readHostDaemonRecord(dataDir)).not.toBeNull();
  });

  it("refuses with the PID when there is no record, and signals nothing", async () => {
    const dataDir = await tempDir();
    const stopVerified = vi.fn();
    const result = await ensureHostDaemonPortAvailable({
      dataDir,
      deps: depsFor({ findPortHolderPid: async () => 77, stopVerified }),
      port: 38887,
    });
    expect(result.kind).toBe("refused");
    expect(result.kind === "refused" && result.pid).toBe(77);
    expect(stopVerified).not.toHaveBeenCalled();
  });

  it("refuses when the recorded pid is dead", async () => {
    const dataDir = await tempDir();
    await writeRecord(dataDir, 4242);
    const { kill } = processOps(null);
    const result = await ensureHostDaemonPortAvailable({
      dataDir,
      deps: depsFor({
        findPortHolderPid: async () => 4242,
        stopVerified: (args) =>
          stopVerifiedProcess({
            ...args,
            processOps: {
              isRunning: () => false,
              kill,
              readIdentity: async () => null,
              waitForExit: async () => true,
            },
          }),
      }),
      port: 38887,
    });
    expect(result.kind).toBe("refused");
    expect(kill).not.toHaveBeenCalled();
  });

  it("refuses when the identity differs, including a reused pid on the same entry path", async () => {
    const dataDir = await tempDir();
    await writeRecord(dataDir, 4242);
    for (const identity of [
      { command: "node /usr/bin/other", startedAt: Date.now() },
      { command: `node ${ENTRY}`, startedAt: Date.now() - 3_600_000 },
    ]) {
      const { kill, ops } = processOps(identity);
      const result = await ensureHostDaemonPortAvailable({
        dataDir,
        deps: depsFor({
          findPortHolderPid: async () => 4242,
          stopVerified: (args) =>
            stopVerifiedProcess({ ...args, processOps: ops }),
        }),
        port: 38887,
      });
      expect(result.kind).toBe("refused");
      expect(kill).not.toHaveBeenCalled();
    }
  });

  it("refuses when the identity cannot be read", async () => {
    const dataDir = await tempDir();
    await writeRecord(dataDir, 4242);
    const { kill, ops } = processOps(null);
    const result = await ensureHostDaemonPortAvailable({
      dataDir,
      deps: depsFor({
        findPortHolderPid: async () => 4242,
        stopVerified: (args) =>
          stopVerifiedProcess({ ...args, processOps: ops }),
      }),
      port: 38887,
    });
    expect(result.kind).toBe("refused");
    expect(kill).not.toHaveBeenCalled();
  });

  it("words the refusal for Windows and for an unknown PID", () => {
    expect(
      formatHostDaemonRefusal({ pid: 12, platform: "win32", port: 38887 }),
    ).toBe(
      "A host daemon that vbb did not start is running on port 38887 (PID 12; see `Get-NetTCPConnection -LocalPort 38887`, stop it with `Stop-Process -Id 12`). Stop that process, then start vbb again.",
    );
    expect(
      formatHostDaemonRefusal({ pid: null, platform: "linux", port: 38887 }),
    ).toBe(
      "A host daemon that vbb did not start is running on port 38887 (see `lsof -nP -iTCP:38887 -sTCP:LISTEN`). Stop that process, then start vbb again.",
    );
  });
});

describe("start guard", () => {
  it("refuses another server with the exact message and exit code 1", async () => {
    const official = await listen({ ok: true });
    const errors: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      errors.push(String(chunk));
      return true;
    });

    const refused = await refuseWhenPortsHeldByOthers({
      context: {
        daemonPort: 1,
        dataDir: await tempDir(),
        serverPort: official.port,
      },
      serverListenerUrl: `http://127.0.0.1:${official.port}`,
    });

    expect(refused).toBe(true);
    expect(process.exitCode).toBe(1);
    expect(errors.join("")).toBe(`${formatServerRefusal(official.port)}\n`);
    expect(formatServerRefusal(38986, "darwin")).toBe(
      "Another process on port 38986 is not a vbb server (find it with `lsof -nP -iTCP:38986 -sTCP:LISTEN`). Stop it first.",
    );
    expect(formatServerRefusal(38986, "win32")).toBe(
      "Another process on port 38986 is not a vbb server (find it with `Get-NetTCPConnection -LocalPort 38986`). Stop it first.",
    );
  });

  it("refuses while a database backup restore is running, and starts once it has ended", async () => {
    const dataDir = await tempDir();
    const closed = await listen({});
    const port = closed.port;
    servers.at(-1)?.close();
    const errors: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      errors.push(String(chunk));
      return true;
    });
    writeDbBackupRestoring(dataDir, {
      ...readOwnDbBackupRestoreOwner(),
      installs: [],
      moved: [],
      name: "bb-pre-vbb-20260101T000000Z.bundle",
      phase: "staging",
      rollbackPath: join(dataDir, "db-restore-rollback-x"),
      stagingPath: join(dataDir, "db-restore-staging-x"),
    });
    const args = {
      context: { daemonPort: port, dataDir, serverPort: port },
      serverListenerUrl: `http://127.0.0.1:${port}`,
    };

    expect(await refuseWhenPortsHeldByOthers(args)).toBe(true);
    expect(process.exitCode).toBe(1);
    expect(errors.join("")).toContain("Wait for it to finish");
    process.exitCode = undefined;
    clearDbBackupRestoring(dataDir);
    expect(await refuseWhenPortsHeldByOthers(args)).toBe(false);
  });

  it("lets a running vbb server through to the existing already-running flow", async () => {
    const ours = await listen({ ok: true, product: "vbb" });
    const refused = await refuseWhenPortsHeldByOthers({
      context: {
        daemonPort: 1,
        dataDir: await tempDir(),
        serverPort: ours.port,
      },
      serverListenerUrl: `http://127.0.0.1:${ours.port}`,
    });
    expect(refused).toBe(false);
  });

  it("starts when nothing answers and the daemon port is free", async () => {
    const dir = await tempDir();
    const closed = await listen({});
    const port = closed.port;
    servers.at(-1)?.close();
    const refused = await refuseWhenPortsHeldByOthers({
      context: { daemonPort: port, dataDir: dir, serverPort: port },
      serverListenerUrl: `http://127.0.0.1:${port}`,
    });
    expect(refused).toBe(false);
    expect(
      await readFile(formatHostDaemonRecordPath(dir), "utf8").catch(() => null),
    ).toBeNull();
  });
});

describe("refuseWhenPortsHeldByOthers on a data directory another server holds", () => {
  async function holdAdminSocket(dataDir: string): Promise<void> {
    await mkdir(join(dataDir, "admin"), { mode: 0o700, recursive: true });
    const holder = createTcpServer();
    tcpServers.push(holder);
    await new Promise<void>((resolveListen) =>
      holder.listen(join(dataDir, "admin", "maintenance.sock"), resolveListen),
    );
  }

  it("refuses with the data directory and does not start", async () => {
    const dir = await tempDir();
    await holdAdminSocket(dir);
    const closed = await listen({});
    const port = closed.port;
    servers.at(-1)?.close();
    const errors: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      errors.push(String(chunk));
      return true;
    });

    const refused = await refuseWhenPortsHeldByOthers({
      context: { daemonPort: port, dataDir: dir, serverPort: port },
      serverListenerUrl: `http://127.0.0.1:${port}`,
    });

    expect(refused).toBe(true);
    expect(process.exitCode).toBe(1);
    expect(errors.join("")).toBe(
      `Another server is using this data directory (${dir}). Quit it first, then start vbb.\n`,
    );
  });

  it("starts when the admin socket file is stale", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "admin"), { mode: 0o700, recursive: true });
    await writeFile(join(dir, "admin", "maintenance.sock"), "");
    const closed = await listen({});
    const port = closed.port;
    servers.at(-1)?.close();
    const refused = await refuseWhenPortsHeldByOthers({
      context: { daemonPort: port, dataDir: dir, serverPort: port },
      serverListenerUrl: `http://127.0.0.1:${port}`,
    });
    expect(refused).toBe(false);
  });
});

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createTcpServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address !== null
          ? resolvePort(address.port)
          : reject(new Error("no port")),
      );
    });
  });
}

async function spawnDaemonStandIn(
  dir: string,
  port: number,
): Promise<{ child: ChildProcess; entryPath: string }> {
  const entryPath = join(dir, "daemon-stand-in.cjs");
  await writeFile(
    entryPath,
    `require("node:net").createServer().listen(Number(process.argv[2]), "127.0.0.1", () => process.stdout.write("ready\\n"));\n`,
  );
  const child = spawn(process.execPath, [entryPath, String(port)], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  children.push(child);
  await new Promise<void>((resolveReady, reject) => {
    child.once("error", reject);
    child.stdout?.once("data", () => resolveReady());
  });
  return { child, entryPath };
}

async function writeLiveRuntimeRecord(
  dataDir: string,
  pid: number,
): Promise<void> {
  await writeBbAppRuntimeFile({
    dataDir,
    entryPath: "/opt/vbb/launcher.js",
    pid,
    serverUrl: "http://127.0.0.1:38896",
    startedAt: new Date().toISOString(),
    surface: "web",
    version: "1.0.0",
  });
}

describe("daemon guard order", () => {
  it("leaves a recorded daemon alone while a live launcher is recorded, even if the server stalls", async () => {
    const dir = await tempDir();
    const dataDir = join(dir, "data");
    const daemonPort = await freePort();
    const { child, entryPath } = await spawnDaemonStandIn(dir, daemonPort);
    await recordSpawnedHostDaemon({
      dataDir,
      entryPath,
      pid: child.pid,
    });
    await writeLiveRuntimeRecord(dataDir, process.ppid);
    const stalled = createTcpServer(() => undefined);
    tcpServers.push(stalled);
    await new Promise<void>((resolveListen) =>
      stalled.listen(0, "127.0.0.1", resolveListen),
    );
    const serverPort = (stalled.address() as { port: number }).port;

    const refused = await refuseWhenPortsHeldByOthers({
      context: { daemonPort, dataDir, serverPort },
      serverListenerUrl: `http://127.0.0.1:${serverPort}`,
    });

    expect(refused).toBe(false);
    expect(isProcessRunning(child.pid ?? 0)).toBe(true);
    expect(await readHostDaemonRecord(dataDir)).not.toBeNull();
  });

  it("still stops its own recorded daemon when the recorded launcher is gone", async () => {
    const dir = await tempDir();
    const dataDir = join(dir, "data");
    const daemonPort = await freePort();
    const { child, entryPath } = await spawnDaemonStandIn(dir, daemonPort);
    await recordSpawnedHostDaemon({
      dataDir,
      entryPath,
      pid: child.pid,
    });
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolveExit) => gone.once("exit", resolveExit));
    await writeLiveRuntimeRecord(dataDir, gone.pid ?? 0);
    const closed = await freePort();

    const refused = await refuseWhenPortsHeldByOthers({
      context: { daemonPort, dataDir, serverPort: closed },
      serverListenerUrl: `http://127.0.0.1:${closed}`,
    });

    expect(refused).toBe(false);
    await vi.waitFor(() =>
      expect(isProcessRunning(child.pid ?? 0)).toBe(false),
    );
    expect(await readHostDaemonRecord(dataDir)).toBeNull();
  });
});

describe("daemon owned by another live launcher", () => {
  async function setUp(launcherPid: number): Promise<{
    child: ChildProcess;
    context: { daemonPort: number; dataDir: string; serverPort: number };
  }> {
    const dir = await tempDir();
    const dataDir = join(dir, "data");
    const daemonPort = await freePort();
    const { child, entryPath } = await spawnDaemonStandIn(dir, daemonPort);
    await recordSpawnedHostDaemon({
      dataDir,
      entryPath,
      launcherPid,
      pid: child.pid,
    });
    return {
      child,
      context: { daemonPort, dataDir, serverPort: await freePort() },
    };
  }

  it("refuses and signals nothing while the launcher that owns the daemon is alive", async () => {
    const launcher = spawn(process.execPath, [
      "-e",
      "setTimeout(() => {}, 60000)",
    ]);
    children.push(launcher);
    const { child, context } = await setUp(launcher.pid ?? 0);
    const errors: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      errors.push(String(chunk));
      return true;
    });

    const refused = await refuseWhenPortsHeldByOthers({
      context,
      serverListenerUrl: `http://127.0.0.1:${context.serverPort}`,
    });

    expect(refused).toBe(true);
    expect(process.exitCode).toBe(1);
    expect(errors.join("")).toContain(`PID ${String(launcher.pid)}`);
    expect(isProcessRunning(child.pid ?? 0)).toBe(true);
    expect(await readHostDaemonRecord(context.dataDir)).not.toBeNull();
  });

  it("stops the daemon once the launcher that owns it is gone", async () => {
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolveExit) => gone.once("exit", resolveExit));
    const { child, context } = await setUp(gone.pid ?? 0);

    const refused = await refuseWhenPortsHeldByOthers({
      context,
      serverListenerUrl: `http://127.0.0.1:${context.serverPort}`,
    });

    expect(refused).toBe(false);
    await vi.waitFor(() =>
      expect(isProcessRunning(child.pid ?? 0)).toBe(false),
    );
  });
});

describe("own daemon against a real process", () => {
  it("stops its own daemon, and refuses the same pid recorded with a different start time", async () => {
    const dir = await tempDir();
    const dataDir = join(dir, "data");
    const port = await freePort();
    const real = {
      findPortHolderPid: async (): Promise<number | null> => null,
      isPortHeld: async (): Promise<boolean> => true,
      platform: process.platform,
      stopVerified: stopVerifiedProcess,
    };

    const own = await spawnDaemonStandIn(dir, port);
    await recordSpawnedHostDaemon({
      dataDir,
      entryPath: own.entryPath,
      pid: own.child.pid,
    });
    const stopped = await ensureHostDaemonPortAvailable({
      dataDir,
      deps: { ...real, findPortHolderPid: async () => own.child.pid ?? null },
      port,
    });
    expect(stopped).toEqual({ kind: "stopped-own" });
    await vi.waitFor(() =>
      expect(isProcessRunning(own.child.pid ?? 0)).toBe(false),
    );

    const other = await spawnDaemonStandIn(dir, await freePort());
    await recordSpawnedHostDaemon({
      dataDir,
      entryPath: other.entryPath,
      pid: other.child.pid,
    });
    const record = await readHostDaemonRecord(dataDir);
    await writeFile(
      formatHostDaemonRecordPath(dataDir),
      JSON.stringify({
        ...record,
        startedAt: new Date(
          Date.parse(record?.startedAt ?? "") - 3_600_000,
        ).toISOString(),
      }),
    );
    const refused = await ensureHostDaemonPortAvailable({
      dataDir,
      deps: { ...real, findPortHolderPid: async () => other.child.pid ?? null },
      port,
    });

    expect(refused.kind).toBe("refused");
    expect(isProcessRunning(other.child.pid ?? 0)).toBe(true);
  });
});

describe("moved computer with a machine service", () => {
  const MOVED: ServerMovedFile = {
    connectHandle: "sawyer",
    fromHostId: "host-old",
    mode: "connect",
    moveId: "move-1",
    movedAt: 1_757_000_000_000,
    oldCopyEntries: [],
    serverUrl: "https://bb.example",
    toHostId: "host-new",
    toHostName: "desktop",
    version: 1,
  };

  async function writeService(
    homeDir: string,
    dataDir: string,
    marked: boolean,
  ): Promise<void> {
    const directory = join(homeDir, "Library", "LaunchAgents");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "app.getbb.host-daemon.test.plist"),
      `<plist><dict><key>EnvironmentVariables</key><dict><key>BB_DATA_DIR</key><string>${dataDir}</string>${marked ? "<key>BB_PRODUCT</key><string>vbb</string>" : ""}</dict></dict></plist>`,
    );
  }

  it("is true only with a moved file and a vbb-marked service for this data dir", async () => {
    const root = await tempDir();
    const dataDir = join(root, "data");
    const homeDir = join(root, "home");
    await mkdir(dataDir, { recursive: true });

    await writeService(homeDir, dataDir, true);
    expect(await hasMovedMachineService(dataDir, "darwin", homeDir)).toBe(
      false,
    );

    await writeServerMovedFile(dataDir, MOVED);
    expect(await hasMovedMachineService(dataDir, "darwin", homeDir)).toBe(true);

    await writeService(homeDir, dataDir, false);
    expect(await hasMovedMachineService(dataDir, "darwin", homeDir)).toBe(
      false,
    );

    await rm(join(homeDir, "Library"), { force: true, recursive: true });
    expect(await hasMovedMachineService(dataDir, "darwin", homeDir)).toBe(
      false,
    );
  });

  it("does not refuse a held daemon port when a moved computer is served by a machine service, and refuses otherwise", async () => {
    const dataDir = await tempDir();
    const held = {
      findPortHolderPid: async () => 77,
      isPortHeld: async () => true,
      platform: "darwin" as const,
      stopVerified: vi.fn(),
    };

    const allowed = await ensureHostDaemonPortAvailable({
      dataDir,
      deps: { ...held, hasMovedMachineService: async () => true },
      port: 38887,
    });
    const refused = await ensureHostDaemonPortAvailable({
      dataDir,
      deps: { ...held, hasMovedMachineService: async () => false },
      port: 38887,
    });

    expect(allowed).toEqual({ kind: "free" });
    expect(refused.kind).toBe("refused");
    expect(held.stopVerified).not.toHaveBeenCalled();
  });
});
