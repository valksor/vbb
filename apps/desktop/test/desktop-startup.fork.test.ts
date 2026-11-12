import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDesktopDbBackupWatcher,
  formatDesktopPortConflict,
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
    directories.splice(0).map((dir) => rm(dir, { force: true, recursive: true })),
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
  it("tells the user to quit official bb first, with the port", () => {
    expect(
      formatDesktopPortConflict(
        "http://127.0.0.1:38886",
        NOT_VBB_PROBE_REASON,
      ),
    ).toEqual({
      details:
        "Another server (official bb or an older build) is running on port 38886. Quit it first. /health does not report product vbb.",
      title: "Quit official bb first (port 38886)",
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

    expect(refusal?.title).toBe("Quit official bb first");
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
