import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatDbBackupProgressPath,
  writeDbBackupProgress,
} from "@bb/config/db-backup-progress";
import { waitForServerHealth } from "../src/launcher.js";

const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const childScript = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "db-backup-child.fork.mjs",
);
const scratchDirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
  }
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vbb-backup-wait-"));
  scratchDirs.push(dir);
  return dir;
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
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

async function until(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the backup to start");
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  }
}

describe("startup waits for a database backup", () => {
  it("keeps waiting past the health timeout while a real blocking VACUUM INTO runs", async () => {
    const dataDir = scratchDir();
    const port = await freePort();
    const child = spawn(
      process.execPath,
      [
        "--conditions=source",
        "--import",
        "tsx",
        childScript,
        dataDir,
        String(port),
        "launch-1",
        "400",
      ],
      { cwd: repoRoot, stdio: "ignore" },
    );
    children.push(child);
    await until(() => existsSync(formatDbBackupProgressPath(dataDir)), 60_000);
    const messages: string[] = [];

    await waitForServerHealth({
      backup: {
        intervalMs: 200,
        onProgress: (message) => messages.push(message),
        stallLimitMs: 60_000,
      },
      childProcess: child,
      dataDir,
      expectedLaunchId: "launch-1",
      timeoutMs: 100,
      url: `http://127.0.0.1:${port}/health`,
    });

    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0]).toMatch(
      /^Backing up the database before migrating \(\d+\.\d\/\d+\.\d GB\)…$/u,
    );
    expect(existsSync(formatDbBackupProgressPath(dataDir))).toBe(false);
  }, 120_000);

  it("still fails startup when the partial file stops growing", async () => {
    const dataDir = scratchDir();
    const partialPath = join(dataDir, "bb.db.partial");
    writeFileSync(partialPath, "stuck");
    writeDbBackupProgress(dataDir, {
      partialPath,
      pid: process.pid,
      targetBytes: 1_000_000_000,
    });
    const port = await freePort();

    await expect(
      waitForServerHealth({
        backup: { intervalMs: 20, stallLimitMs: 120 },
        childProcess: null,
        dataDir,
        expectedLaunchId: "launch-1",
        timeoutMs: 50,
        url: `http://127.0.0.1:${port}/health`,
      }),
    ).rejects.toThrow(
      `Timed out waiting for health at http://127.0.0.1:${port}/health`,
    );
  });

  it("fails as before when no backup is running", async () => {
    const dataDir = scratchDir();
    const port = await freePort();
    await expect(
      waitForServerHealth({
        childProcess: null,
        dataDir,
        expectedLaunchId: "launch-1",
        timeoutMs: 50,
        url: `http://127.0.0.1:${port}/health`,
      }),
    ).rejects.toThrow("Timed out waiting for health");
  });
});
