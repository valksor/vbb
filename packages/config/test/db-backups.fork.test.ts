import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatDbBackupsDir,
  formatUtcStamp,
  listDbBackups,
  pruneDbBackups,
} from "../src/db-backups.fork.js";
import {
  DB_BACKUP_VERIFYING_MESSAGE,
  clearDbBackupProgress,
  createDbBackupDeadline,
  formatDbBackupProgressPath,
  createDbBackupWatcher,
  formatDbBackupProgressMessage,
  writeDbBackupProgress,
} from "../src/db-backup-progress.fork.js";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vbb-backups-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { force: true, recursive: true });
  }
});

async function seed(dataDir: string): Promise<void> {
  const directory = formatDbBackupsDir(dataDir);
  await mkdir(directory, { recursive: true });
  const stamp = (date: string): string => formatUtcStamp(new Date(date));
  await writeFile(
    join(directory, `bb-pre-vbb-${stamp("2026-01-01T00:00:00Z")}.db`),
    "pinned",
  );
  await writeFile(
    join(
      directory,
      `bb-${stamp("2026-02-01T00:00:00Z")}-0154_thread_purges.db`,
    ),
    "rolling-1",
  );
  await writeFile(
    join(
      directory,
      `bb-${stamp("2026-03-01T00:00:00Z")}-0158_sudden_goliath.db`,
    ),
    "rolling-2",
  );
  await writeFile(join(directory, "something-else.db"), "unrelated");
  await writeFile(join(directory, "bb-x.db.partial"), "partial");
}

describe("db backup listing and pruning", () => {
  it("lists name, size, date and kind, oldest first, and ignores other files", async () => {
    const dataDir = await tempDir();
    await seed(dataDir);

    const entries = listDbBackups(dataDir);

    expect(entries.map((entry) => [entry.kind, entry.sizeBytes])).toEqual([
      ["pinned", 6],
      ["rolling", 9],
      ["rolling", 9],
    ]);
    expect(entries[0]?.createdAt.toISOString()).toBe(
      "2026-01-01T00:00:00.000Z",
    );
    expect(entries[1]?.name).toContain("0154_thread_purges");
  });

  it("prunes rolling copies and keeps the pinned copy unless asked", async () => {
    const dataDir = await tempDir();
    await seed(dataDir);

    const removed = pruneDbBackups(dataDir, { includePinned: false });

    expect(removed.map((entry) => entry.kind)).toEqual(["rolling", "rolling"]);
    expect(listDbBackups(dataDir).map((entry) => entry.kind)).toEqual([
      "pinned",
    ]);

    pruneDbBackups(dataDir, { includePinned: true });
    expect(listDbBackups(dataDir)).toEqual([]);
    expect(
      (await stat(join(formatDbBackupsDir(dataDir), "something-else.db"))).size,
    ).toBe(9);
  });

  it("lists nothing when there is no backup directory", async () => {
    expect(listDbBackups(await tempDir())).toEqual([]);
  });
});

describe("db backup progress watcher", () => {
  it("keeps waiting while the pid is alive and the partial file grows", async () => {
    const dataDir = await tempDir();
    const partialPath = join(dataDir, "bb.db.partial");
    await writeFile(partialPath, "a");
    writeDbBackupProgress(dataDir, {
      partialPath,
      phase: "copying",
      pid: process.pid,
      targetBytes: 5_000_000_000,
    });
    let now = 0;
    const messages: string[] = [];
    const watcher = createDbBackupWatcher({
      dataDir,
      intervalMs: 10,
      now: () => now,
      onProgress: (message) => messages.push(message),
      stallLimitMs: 100,
    });

    expect(watcher()).toBe(10);
    now = 60;
    await writeFile(partialPath, "ab");
    expect(watcher()).toBe(10);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toBe(formatDbBackupProgressMessage(1, 5_000_000_000));
    expect(messages[0]).toMatch(
      /^Backing up the database before migrating \(0\.0\/5\.0 GB\)…$/u,
    );
  });

  it("gives up when the partial file stops growing for the stall limit", async () => {
    const dataDir = await tempDir();
    const partialPath = join(dataDir, "bb.db.partial");
    await writeFile(partialPath, "stuck");
    writeDbBackupProgress(dataDir, {
      partialPath,
      phase: "copying",
      pid: process.pid,
      targetBytes: 100,
    });
    let now = 0;
    const watcher = createDbBackupWatcher({
      dataDir,
      intervalMs: 10,
      now: () => now,
      stallLimitMs: 100,
    });

    expect(watcher()).toBe(10);
    now = 99;
    expect(watcher()).toBe(10);
    now = 100;
    expect(watcher()).toBeNull();
  });

  it("grants one more wait after the backup ends, because migrations still run", async () => {
    const dataDir = await tempDir();
    const partialPath = join(dataDir, "bb.db.partial");
    await writeFile(partialPath, "x");
    writeDbBackupProgress(dataDir, {
      partialPath,
      phase: "copying",
      pid: process.pid,
      targetBytes: 1,
    });
    const watcher = createDbBackupWatcher({ dataDir, intervalMs: 10 });

    expect(watcher()).toBe(10);
    clearDbBackupProgress(dataDir);
    expect(watcher()).toBe("finished");
    expect(watcher()).toBeNull();
  });

  it("gives up when the pid died or the file is gone", async () => {
    const dataDir = await tempDir();
    const partialPath = join(dataDir, "bb.db.partial");
    await writeFile(partialPath, "x");
    writeDbBackupProgress(dataDir, {
      partialPath,
      phase: "copying",
      pid: 999_999,
      targetBytes: 1,
    });

    expect(
      createDbBackupWatcher({ dataDir, isRunning: () => false })(),
    ).toBeNull();
    clearDbBackupProgress(dataDir);
    expect(createDbBackupWatcher({ dataDir })()).toBeNull();
  });

  it("does not apply the growth rule while the backup is verifying, only the pid check", async () => {
    const dataDir = await tempDir();
    const partialPath = join(dataDir, "bb.db.partial");
    await writeFile(partialPath, "complete copy");
    writeDbBackupProgress(dataDir, {
      partialPath,
      phase: "verifying",
      pid: process.pid,
      targetBytes: 100,
    });
    let now = 0;
    let alive = true;
    const messages: string[] = [];
    const watcher = createDbBackupWatcher({
      dataDir,
      intervalMs: 10,
      isRunning: () => alive,
      now: () => now,
      onProgress: (message) => messages.push(message),
      stallLimitMs: 100,
    });

    expect(watcher()).toBe(10);
    now = 10_000;
    expect(watcher()).toBe(10);
    expect(messages).toEqual([
      DB_BACKUP_VERIFYING_MESSAGE,
      DB_BACKUP_VERIFYING_MESSAGE,
    ]);
    alive = false;
    expect(watcher()).toBeNull();
  });

  it("reads a progress file without a phase as copying", async () => {
    const dataDir = await tempDir();
    const partialPath = join(dataDir, "bb.db.partial");
    await writeFile(partialPath, "stuck");
    await mkdir(join(dataDir, "vbb"), { recursive: true });
    await writeFile(
      formatDbBackupProgressPath(dataDir),
      `${JSON.stringify({ partialPath, pid: process.pid, targetBytes: 5 })}\n`,
    );
    let now = 0;
    const watcher = createDbBackupWatcher({
      dataDir,
      now: () => now,
      stallLimitMs: 100,
    });

    expect(watcher()).toBe(10_000);
    now = 100;
    expect(watcher()).toBeNull();
  });
});

describe("db backup deadline", () => {
  it("expires when no backup runs", () => {
    let now = 0;
    const expired = createDbBackupDeadline({
      now: () => now,
      timeoutMs: 50,
      watcher: () => null,
    });

    expect(expired()).toBe(false);
    now = 51;
    expect(expired()).toBe(true);
  });

  it("extends by the watcher interval while a backup runs and expires when it stalls", () => {
    let now = 0;
    let result: number | "finished" | null = 20;
    const expired = createDbBackupDeadline({
      now: () => now,
      timeoutMs: 50,
      watcher: () => result,
    });

    now = 51;
    expect(expired()).toBe(false);
    now = 70;
    expect(expired()).toBe(false);
    now = 72;
    result = null;
    expect(expired()).toBe(true);
  });

  it("grants a full window after a backup that ended before the deadline", () => {
    let now = 0;
    const samples: (number | "finished" | null)[] = [
      20,
      "finished",
      null,
      null,
    ];
    const expired = createDbBackupDeadline({
      now: () => now,
      timeoutMs: 50,
      watcher: () => samples.shift() ?? null,
    });

    expect(expired()).toBe(false);
    now = 10;
    expect(expired()).toBe(false);
    now = 20;
    expect(expired()).toBe(false);
    now = 51;
    expect(expired()).toBe(false);
    now = 100;
    expect(expired()).toBe(false);
    now = 102;
    expect(expired()).toBe(true);
  });
});
