import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  stopVerifiedProcess,
  type VerifiedProcessOps,
} from "@bb/config/verified-process-stop";
import {
  ensureHostDaemonPortAvailable,
  formatHostDaemonRefusal,
  formatHostDaemonRecordPath,
  formatServerRefusal,
  probeServerProduct,
  readHostDaemonRecord,
  recordSpawnedHostDaemon,
  type HostDaemonPortDeps,
} from "../src/host-daemon-ownership.fork.js";
import { refuseWhenPortsHeldByOthers } from "../src/launcher.fork.js";

const tempDirs: string[] = [];
const servers: Server[] = [];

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
        "A host daemon that vbb did not start is running on port 38887 (PID 9001; see `lsof -nP -iTCP:38887 -sTCP:LISTEN`). Quit official bb, or stop that process, then start vbb again.",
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
      "A host daemon that vbb did not start is running on port 38887 (PID 12; see `Get-NetTCPConnection -LocalPort 38887`, stop it with `Stop-Process -Id 12`). Quit official bb, or stop that process, then start vbb again.",
    );
    expect(
      formatHostDaemonRefusal({ pid: null, platform: "linux", port: 38887 }),
    ).toBe(
      "A host daemon that vbb did not start is running on port 38887 (see `lsof -nP -iTCP:38887 -sTCP:LISTEN`). Quit official bb, or stop that process, then start vbb again.",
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
    expect(formatServerRefusal(38886)).toBe(
      "Another server (official bb or an older build) is running on port 38886. Quit it first.",
    );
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
