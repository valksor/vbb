import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearDbBackupRestoring,
  readOwnDbBackupRestoreOwner,
  writeDbBackupRestoring,
} from "@bb/config/db-backups";
import {
  createDesktopDbBackupWatcher,
  formatDesktopPortConflict,
  refuseWhenAnotherServerUsesDataDir,
  refuseWhenDaemonPortHeldByOthers,
} from "../src/desktop-startup.fork.js";
import { NOT_VBB_PROBE_REASON } from "../src/server-probe.js";
import type { HostDaemonPortDeps } from "../../../packages/bb-app/src/host-daemon-ownership.fork.js";

const directories: string[] = [];

async function makeDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vbb-desktop-startup-"));
  directories.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => rm(dir, { force: true, recursive: true })),
  );
});

function depsFor(overrides: Partial<HostDaemonPortDeps>): HostDaemonPortDeps {
  return {
    findPortHolderPid: async () => null,
    isPortHeld: async () => false,
    platform: "darwin",
    stopVerified: vi.fn(),
    ...overrides,
  };
}

describe("formatDesktopPortConflict", () => {
  it("names the port and how to find the process, not a product", () => {
    expect(
      formatDesktopPortConflict("http://127.0.0.1:38886", NOT_VBB_PROBE_REASON),
    ).toEqual({
      details:
        "Another process on port 38886 is not a vbb server (find it with `lsof -nP -iTCP:38886 -sTCP:LISTEN`). Stop it first. /health does not report product vbb.",
      title: "Another process is using port 38886",
    });
  });
});

describe("formatDesktopPortConflict for other failures", () => {
  it("keeps the generic port conflict for a server that fails its health check", () => {
    expect(
      formatDesktopPortConflict(
        "http://127.0.0.1:38886",
        "/health returned HTTP 503",
      ),
    ).toEqual({
      details:
        "Port http://127.0.0.1:38886 is already in use, but it is not a compatible vbb server: /health returned HTTP 503.",
      title: "Port conflict",
    });
  });
});

describe("refuseWhenDaemonPortHeldByOthers", () => {
  it("passes when the daemon port is free", async () => {
    const dataDir = await makeDataDir();

    await expect(
      refuseWhenDaemonPortHeldByOthers({
        daemonPort: 38_887,
        dataDir,
        deps: depsFor({}),
      }),
    ).resolves.toBeNull();
  });

  it("refuses a daemon vbb did not start and never signals it", async () => {
    const dataDir = await makeDataDir();
    const stopVerified = vi.fn();

    const refusal = await refuseWhenDaemonPortHeldByOthers({
      daemonPort: 38_887,
      dataDir,
      deps: depsFor({
        findPortHolderPid: async () => 4_321,
        isPortHeld: async () => true,
        stopVerified,
      }),
    });

    expect(refusal?.title).toBe("Host daemon port 38887 is in use");
    expect(refusal?.details).toContain("PID 4321");
    expect(refusal?.details).toContain("port 38887");
    expect(stopVerified).not.toHaveBeenCalled();
  });

  it("stops vbb's own recorded daemon and lets the start go on", async () => {
    const dataDir = await makeDataDir();
    await mkdir(join(dataDir, "vbb"), { recursive: true });
    await writeFile(
      join(dataDir, "vbb", "host-daemon.json"),
      JSON.stringify({
        entryPath: "/opt/vbb/host-daemon/dist/index.js",
        launcherPid: 888,
        pid: 777,
        startedAt: "2026-11-01T10:00:00.000Z",
      }),
    );
    const stopVerified = vi.fn().mockResolvedValue({ kind: "stopped" });

    await expect(
      refuseWhenDaemonPortHeldByOthers({
        daemonPort: 38_887,
        dataDir,
        deps: depsFor({
          findPortHolderPid: async () => 777,
          isPortHeld: async () => true,
          isProcessRunning: () => false,
          readRuntimeFile: async () => null,
          stopVerified,
        }),
      }),
    ).resolves.toBeNull();
    expect(stopVerified).toHaveBeenCalledWith(
      expect.objectContaining({
        pid: 777,
        verifyTokens: ["/opt/vbb/host-daemon/dist/index.js"],
      }),
    );
  });

  async function writeDaemonRecord(
    dataDir: string,
    launcherPid: number,
  ): Promise<void> {
    await mkdir(join(dataDir, "vbb"), { recursive: true });
    await writeFile(
      join(dataDir, "vbb", "host-daemon.json"),
      JSON.stringify({
        entryPath: "/opt/vbb/host-daemon/dist/index.js",
        launcherPid,
        pid: 777,
        startedAt: "2026-11-01T10:00:00.000Z",
      }),
    );
  }

  const runtimeRecord = {
    entryPath: "/opt/vbb/dist/vbb.js",
    pid: 4242,
    serverUrl: "http://127.0.0.1:38896",
    startedAt: "2026-11-01T10:00:00.000Z",
    surface: "web",
    version: "1.0.0",
  };

  it("refuses to stop a recorded daemon whose launcher is still running, and stops it once the launcher is gone", async () => {
    const dataDir = await makeDataDir();
    await writeDaemonRecord(dataDir, 888);
    const stopVerified = vi.fn().mockResolvedValue({ kind: "stopped" });
    const deps = (launcherRunning: boolean): HostDaemonPortDeps =>
      depsFor({
        findPortHolderPid: async () => 777,
        isPortHeld: async () => true,
        isProcessRunning: (pid) => launcherRunning && pid === 888,
        readRuntimeFile: async () => null,
        stopVerified,
      });

    const refusal = await refuseWhenDaemonPortHeldByOthers({
      daemonPort: 38_887,
      dataDir,
      deps: deps(true),
    });
    expect(refusal?.details).toContain("PID 888");
    expect(stopVerified).not.toHaveBeenCalled();

    await expect(
      refuseWhenDaemonPortHeldByOthers({
        daemonPort: 38_887,
        dataDir,
        deps: deps(false),
      }),
    ).resolves.toBeNull();
    expect(stopVerified).toHaveBeenCalledTimes(1);
  });

  it("leaves the daemon alone while a live launcher holds the runtime record, and stops it when that launcher is gone", async () => {
    const dataDir = await makeDataDir();
    await writeDaemonRecord(dataDir, 4242);
    const stopVerified = vi.fn().mockResolvedValue({ kind: "stopped" });
    const deps = (launcherRunning: boolean): HostDaemonPortDeps =>
      depsFor({
        findPortHolderPid: async () => 777,
        isPortHeld: async () => true,
        isProcessRunning: () => launcherRunning,
        readRuntimeFile: async () => runtimeRecord,
        stopVerified,
      });

    await expect(
      refuseWhenDaemonPortHeldByOthers({
        daemonPort: 38_887,
        dataDir,
        deps: deps(true),
      }),
    ).resolves.toBeNull();
    expect(stopVerified).not.toHaveBeenCalled();

    await expect(
      refuseWhenDaemonPortHeldByOthers({
        daemonPort: 38_887,
        dataDir,
        deps: deps(false),
      }),
    ).resolves.toBeNull();
    expect(stopVerified).toHaveBeenCalledTimes(1);
  });

  it("does not refuse a held daemon port on a moved computer served by a machine service", async () => {
    const dataDir = await makeDataDir();
    const stopVerified = vi.fn();
    const held = {
      findPortHolderPid: async () => 4321,
      isPortHeld: async () => true,
      stopVerified,
    };

    await expect(
      refuseWhenDaemonPortHeldByOthers({
        daemonPort: 38_887,
        dataDir,
        deps: depsFor({ ...held, hasMovedMachineService: async () => true }),
      }),
    ).resolves.toBeNull();
    await expect(
      refuseWhenDaemonPortHeldByOthers({
        daemonPort: 38_887,
        dataDir,
        deps: depsFor({ ...held, hasMovedMachineService: async () => false }),
      }),
    ).resolves.toMatchObject({
      title: "Host daemon port 38887 is in use",
    });
    expect(stopVerified).not.toHaveBeenCalled();
  });

  it("skips the check when the data dir or port is unknown", async () => {
    await expect(
      refuseWhenDaemonPortHeldByOthers({ daemonPort: null, dataDir: null }),
    ).resolves.toBeNull();
  });
});

describe("createDesktopDbBackupWatcher", () => {
  it("returns no watcher without a data dir", () => {
    expect(
      createDesktopDbBackupWatcher({ dataDir: null, onProgress: () => {} }),
    ).toBeUndefined();
  });

  it("reports progress text while the backup grows, then finishes", async () => {
    const dataDir = await makeDataDir();
    await mkdir(join(dataDir, "vbb"), { recursive: true });
    const partialPath = join(dataDir, "bb.db.partial");
    await writeFile(partialPath, Buffer.alloc(1_000));
    await writeFile(
      join(dataDir, "vbb", "db-backup-progress.json"),
      JSON.stringify({ partialPath, pid: 1234, targetBytes: 4_000_000_000 }),
    );
    const messages: string[] = [];
    const watcher = createDesktopDbBackupWatcher({
      dataDir,
      intervalMs: 10_000,
      isRunning: () => true,
      onProgress: (message) => messages.push(message),
    });

    expect(watcher?.()).toBe(10_000);
    expect(messages).toEqual([
      "Backing up the database before migrating (0.0/4.0 GB)…",
    ]);

    await rm(join(dataDir, "vbb", "db-backup-progress.json"));
    expect(watcher?.()).toBe("finished");
  });

  it("stops waiting when the backup process is gone", async () => {
    const dataDir = await makeDataDir();
    await mkdir(join(dataDir, "vbb"), { recursive: true });
    await writeFile(
      join(dataDir, "vbb", "db-backup-progress.json"),
      JSON.stringify({
        partialPath: join(dataDir, "bb.db.partial"),
        pid: 1234,
        targetBytes: 10,
      }),
    );
    const watcher = createDesktopDbBackupWatcher({
      dataDir,
      isRunning: () => false,
      onProgress: () => {},
    });

    expect(watcher?.()).toBeNull();
  });
});

describe("refuseWhenAnotherServerUsesDataDir", () => {
  it("shows a static error naming the data directory while a server holds it", async () => {
    const dataDir = await makeDataDir();
    await mkdir(join(dataDir, "admin"), { mode: 0o700, recursive: true });
    const holder = createServer();
    await new Promise<void>((resolve) =>
      holder.listen(join(dataDir, "admin", "maintenance.sock"), resolve),
    );
    try {
      expect(await refuseWhenAnotherServerUsesDataDir(dataDir)).toEqual({
        details: `Another server is using this data directory (${dataDir}). Quit it first, then start vbb.`,
        title: "Another server is using this data directory",
      });
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });

  it("lets a missing, stale, or unknown data directory start", async () => {
    const dataDir = await makeDataDir();
    expect(await refuseWhenAnotherServerUsesDataDir(dataDir)).toBeNull();
    await mkdir(join(dataDir, "admin"), { mode: 0o700, recursive: true });
    await writeFile(join(dataDir, "admin", "maintenance.sock"), "");
    expect(await refuseWhenAnotherServerUsesDataDir(dataDir)).toBeNull();
    expect(await refuseWhenAnotherServerUsesDataDir(null)).toBeNull();
  });

  it("refuses while a database backup restore is running, and starts once it has ended", async () => {
    const dataDir = await makeDataDir();
    writeDbBackupRestoring(dataDir, {
      ...readOwnDbBackupRestoreOwner(),
      installs: [],
      moved: [],
      name: "bb-pre-vbb-20260101T000000Z.bundle",
      phase: "staging",
      rollbackPath: join(dataDir, "db-restore-rollback-x"),
      stagingPath: join(dataDir, "db-restore-staging-x"),
    });

    const refused = await refuseWhenAnotherServerUsesDataDir(dataDir);

    expect(refused?.title).toBe(
      "A database backup restore is using this data directory",
    );
    expect(refused?.details).toContain("bb-pre-vbb-20260101T000000Z.bundle");
    expect(refused?.details).toContain("Wait for it to finish");
    clearDbBackupRestoring(dataDir);
    expect(await refuseWhenAnotherServerUsesDataDir(dataDir)).toBeNull();
  });
});
