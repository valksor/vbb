import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { writeBbAppRuntimeFile } from "../src/app-runtime-file.js";
import {
  recoverInterruptedDbRestore,
  restoreDbBackup,
} from "../src/db-backup-restore.fork.js";
import {
  buildProcessStartTimeCommand,
  classifyDbBackupRestoring,
  createDbBackupRestoring,
  describeDbRestoreBlockingStart,
  formatDbBackupRestoringPath,
  formatDbBackupsDir,
  listDbBackupNamesInUse,
  listDbBackups,
  listDbRestoreRollbacks,
  pruneDbRestoreRollbacks,
  readBootTimeMs,
  readDbBackupRestoring,
  readOwnDbBackupRestoreOwner,
  parseProcessStartTime,
  readProcessStartedAt,
  writeDbBackupInProgress,
  writeDbBackupRestoring,
} from "../src/db-backups.fork.js";
import { fileURLToPath } from "node:url";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { force: true, recursive: true });
  }
});

async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vbb-restore-"));
  tempDirs.push(dir);
  return dir;
}

const BUNDLE = "bb-pre-vbb-20260101T000000Z.bundle";
const OTHER_BUNDLE = "bb-20260201T000000Z-0163_cold.bundle";
const LEGACY = "bb-pre-vbb-20250101T000000Z.db";
const COLD_PATH = "cold-history/thr_new/new.jsonl.gz";

function createDatabase(
  path: string,
  marker: string,
  coldPaths: string[] = [],
): void {
  const database = new DatabaseSync(path);
  try {
    database.exec(
      "CREATE TABLE marker (value TEXT NOT NULL); CREATE TABLE cold_thread_archives (thread_id TEXT NOT NULL, relative_path TEXT)",
    );
    database.prepare("INSERT INTO marker (value) VALUES (?)").run(marker);
    for (const [index, coldPath] of coldPaths.entries()) {
      database
        .prepare(
          "INSERT INTO cold_thread_archives (thread_id, relative_path) VALUES (?, ?)",
        )
        .run(`thr_${String(index)}`, coldPath);
    }
  } finally {
    database.close();
  }
}

function rollbackOf(result: { rollbackPath: string | null }): string {
  if (result.rollbackPath === null) {
    throw new Error("Expected the restore to keep a rollback directory");
  }
  return result.rollbackPath;
}

function readMarker(path: string): string {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const row = database.prepare("SELECT value FROM marker").get();
    return String(row?.value);
  } finally {
    database.close();
  }
}

async function writeCurrentDataset(dataDir: string): Promise<void> {
  createDatabase(join(dataDir, "bb.db"), "current", [
    "cold-history/thr_old/old.jsonl.gz",
  ]);
  await writeFile(join(dataDir, "bb.db-wal"), "current wal bytes");
  await writeFile(join(dataDir, "bb.db-shm"), "current shm bytes");
  await mkdir(join(dataDir, "cold-history", "thr_old"), { recursive: true });
  await writeFile(
    join(dataDir, "cold-history", "thr_old", "old.jsonl.gz"),
    "old cold bytes",
  );
  await writeFile(join(dataDir, "config.json"), "{}");
}

async function writeWalDataset(dataDir: string): Promise<string[]> {
  const source = join(dataDir, "wal-source.db");
  const committed = ["checkpointed", "wal only one", "wal only two"];
  const database = new DatabaseSync(source);
  try {
    database.exec(
      "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE marker (value TEXT NOT NULL); CREATE TABLE cold_thread_archives (thread_id TEXT NOT NULL, relative_path TEXT);",
    );
    database.prepare("INSERT INTO marker (value) VALUES (?)").run(committed[0]);
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    for (const value of committed.slice(1)) {
      database.prepare("INSERT INTO marker (value) VALUES (?)").run(value);
    }
    await copyFile(source, join(dataDir, "bb.db"));
    await copyFile(`${source}-wal`, join(dataDir, "bb.db-wal"));
  } finally {
    database.close();
  }
  await rm(source, { force: true });
  await rm(`${source}-wal`, { force: true });
  await rm(`${source}-shm`, { force: true });
  expect((await stat(join(dataDir, "bb.db-wal"))).size).toBeGreaterThan(0);
  return committed;
}

function readMarkerValues(path: string): string[] {
  const database = new DatabaseSync(path);
  try {
    return database
      .prepare("SELECT value FROM marker ORDER BY rowid")
      .all()
      .map((row) => String(row.value));
  } finally {
    database.close();
  }
}

async function snapshotDataDir(dataDir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const key = relative(dataDir, path);
      if (key === "vbb") continue;
      if (entry.isDirectory()) {
        files.set(`${key}/`, "dir");
        await walk(path);
      } else {
        files.set(key, (await readFile(path)).toString("base64"));
      }
    }
  };
  await walk(dataDir);
  return files;
}

interface BundleOptions {
  coldFiles?: Record<string, string>;
  databaseReferences?: string[];
  marker?: string;
  missingColdFiles?: { path: string; reason: string; threadId: string }[];
}

async function writeBundle(
  dataDir: string,
  name: string,
  options: BundleOptions = {},
): Promise<string> {
  const bundle = join(formatDbBackupsDir(dataDir), name);
  const coldFiles = options.coldFiles ?? { [COLD_PATH]: "new cold bytes" };
  await mkdir(bundle, { recursive: true });
  createDatabase(
    join(bundle, "bb.db"),
    options.marker ?? "bundle",
    options.databaseReferences ?? Object.keys(coldFiles),
  );
  const files = [
    { path: "bb.db", bytes: await readFile(join(bundle, "bb.db")) },
  ];
  for (const [path, content] of Object.entries(coldFiles)) {
    await mkdir(dirname(join(bundle, path)), { recursive: true });
    await writeFile(join(bundle, path), content);
    files.push({ path, bytes: Buffer.from(content) });
  }
  await writeFile(
    join(bundle, "manifest.json"),
    JSON.stringify({
      createdAt: "2026-01-01T00:00:00.000Z",
      files: files.map((file) => ({
        path: file.path,
        sha256: createHash("sha256").update(file.bytes).digest("hex"),
        size: file.bytes.length,
      })),
      format: "bb-db-backup-bundle",
      migrationTag: "0163_cold",
      missingColdFiles: options.missingColdFiles ?? [],
      version: 1,
    }),
  );
  return bundle;
}

async function writeLegacy(
  dataDir: string,
  name: string,
  options: { references?: string[] } = {},
): Promise<void> {
  await mkdir(formatDbBackupsDir(dataDir), { recursive: true });
  createDatabase(
    join(formatDbBackupsDir(dataDir), name),
    "legacy",
    options.references ?? [],
  );
}

describe("restoreDbBackup", () => {
  it("restores a bundle's database and cold files together and keeps the previous dataset as a rollback", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    await writeBundle(dataDir, OTHER_BUNDLE);
    writeDbBackupInProgress(formatDbBackupsDir(dataDir), OTHER_BUNDLE);
    const before = await snapshotDataDir(dataDir);
    let inUseDuringRestore: string[] = [];

    const result = await restoreDbBackup(dataDir, BUNDLE, {
      afterInstall: () => {
        inUseDuringRestore = [...listDbBackupNamesInUse(dataDir)];
      },
    });

    expect(inUseDuringRestore).toContain(BUNDLE);
    expect(result).toMatchObject({
      coldFileCount: 1,
      format: "bundle",
      name: BUNDLE,
    });
    expect(readMarker(join(dataDir, "bb.db"))).toBe("bundle");
    expect(await readFile(join(dataDir, ...COLD_PATH.split("/")), "utf8")).toBe(
      "new cold bytes",
    );
    expect(existsSync(join(dataDir, "cold-history", "thr_old"))).toBe(false);
    expect(existsSync(join(dataDir, "bb.db-wal"))).toBe(false);
    expect(existsSync(join(dataDir, "bb.db-shm"))).toBe(false);
    expect(await readFile(join(dataDir, "config.json"), "utf8")).toBe("{}");
    const rollback = await snapshotDataDir(rollbackOf(result));
    for (const [path, content] of before) {
      if (path === "config.json" || path.startsWith("vbb")) continue;
      expect(rollback.get(path), path).toBe(content);
    }
    expect(
      (await readdir(dataDir)).filter((name) => name.includes("staging")),
    ).toEqual([]);
    expect(listDbBackups(dataDir).map((entry) => entry.name)).toEqual([
      BUNDLE,
      OTHER_BUNDLE,
    ]);
    expect([...listDbBackupNamesInUse(dataDir)]).toEqual([]);
    expect(
      existsSync(join(formatDbBackupsDir(dataDir), "in-progress.json")),
    ).toBe(false);
  });

  it("installs the files a bundle has and reports the cold files its manifest records as lost", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    const gone = "cold-history/thr_gone/gone.jsonl.gz";
    await writeBundle(dataDir, BUNDLE, {
      databaseReferences: [COLD_PATH, gone],
      missingColdFiles: [
        { path: gone, reason: "digest_mismatch", threadId: "thr_gone" },
      ],
    });

    const result = await restoreDbBackup(dataDir, BUNDLE);

    expect(result.missingColdFiles).toEqual([
      { path: gone, reason: "digest_mismatch", threadId: "thr_gone" },
    ]);
    expect(result.coldFileCount).toBe(1);
    expect(readMarker(join(dataDir, "bb.db"))).toBe("bundle");
    expect(await readFile(join(dataDir, ...COLD_PATH.split("/")), "utf8")).toBe(
      "new cold bytes",
    );
    expect(existsSync(join(dataDir, ...gone.split("/")))).toBe(false);
  });

  it.each([
    [
      "a cold file with different bytes",
      async (bundle: string) => {
        await writeFile(
          join(bundle, ...COLD_PATH.split("/")),
          "NEW COLD BYTES",
        );
      },
      /does not match the sha256/u,
    ],
    [
      "a cold file with a different size",
      async (bundle: string) => {
        await writeFile(join(bundle, ...COLD_PATH.split("/")), "short");
      },
      /bytes but its manifest lists/u,
    ],
    [
      "a missing cold file",
      async (bundle: string) => {
        await rm(join(bundle, ...COLD_PATH.split("/")));
      },
      /is missing/u,
    ],
    [
      "a missing manifest",
      async (bundle: string) => {
        await rm(join(bundle, "manifest.json"));
      },
      /no readable manifest\.json/u,
    ],
    [
      "an invalid manifest",
      async (bundle: string) => {
        await writeFile(join(bundle, "manifest.json"), '{"format":"other"}');
      },
      /manifest is invalid/u,
    ],
    [
      "a database that fails quick_check",
      async (bundle: string) => {
        const garbage = Buffer.alloc(8192, 7);
        await writeFile(join(bundle, "bb.db"), garbage);
        const manifestPath = join(bundle, "manifest.json");
        const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
          files: { path: string; sha256: string; size: number }[];
        };
        for (const file of manifest.files) {
          if (file.path === "bb.db") {
            file.sha256 = createHash("sha256").update(garbage).digest("hex");
            file.size = garbage.length;
          }
        }
        await writeFile(manifestPath, JSON.stringify(manifest));
      },
      /quick_check|not a database|malformed/iu,
    ],
  ])(
    "fails validation and changes nothing for %s",
    async (_label, damage, message) => {
      const dataDir = await tempDataDir();
      await writeCurrentDataset(dataDir);
      const bundle = await writeBundle(dataDir, BUNDLE);
      await damage(bundle);
      const before = await snapshotDataDir(dataDir);

      await expect(restoreDbBackup(dataDir, BUNDLE)).rejects.toThrow(message);

      expect(await snapshotDataDir(dataDir)).toEqual(before);
      expect([...listDbBackupNamesInUse(dataDir)]).toEqual([]);
    },
  );

  it("refuses a bundle whose database references a cold file the bundle does not contain", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE, {
      databaseReferences: [COLD_PATH, "cold-history/thr_gone/gone.jsonl.gz"],
    });
    const before = await snapshotDataDir(dataDir);

    await expect(restoreDbBackup(dataDir, BUNDLE)).rejects.toThrow(
      /references cold-history\/thr_gone\/gone\.jsonl\.gz, which the bundle does not contain/u,
    );

    expect(await snapshotDataDir(dataDir)).toEqual(before);
  });

  it("puts the previous dataset back exactly when the install fails", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    const before = await snapshotDataDir(dataDir);
    let installedDatabase = false;

    await expect(
      restoreDbBackup(dataDir, BUNDLE, {
        afterInstall: () => {
          installedDatabase =
            readMarker(join(dataDir, "bb.db")) === "bundle" &&
            existsSync(join(dataDir, ...COLD_PATH.split("/")));
          throw new Error("disk went away");
        },
      }),
    ).rejects.toThrow(
      /Restoring .* failed and the previous data was put back: disk went away/u,
    );

    expect(installedDatabase).toBe(true);
    expect(await snapshotDataDir(dataDir)).toEqual(before);
    expect([...listDbBackupNamesInUse(dataDir)]).toEqual([]);
  });

  it("puts the previous dataset back when the installed database fails verification", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    const before = await snapshotDataDir(dataDir);

    await expect(
      restoreDbBackup(dataDir, BUNDLE, {
        afterInstall: async () => {
          await writeFile(join(dataDir, "bb.db"), Buffer.alloc(8192, 9));
        },
      }),
    ).rejects.toThrow(/put back/u);

    expect(await snapshotDataDir(dataDir)).toEqual(before);
  });

  it("checks every installed file size before it opens the installed database", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    const before = await snapshotDataDir(dataDir);

    await expect(
      restoreDbBackup(dataDir, BUNDLE, {
        afterInstall: async () => {
          await writeFile(join(dataDir, ...COLD_PATH.split("/")), "x");
          await writeFile(join(dataDir, "bb.db-wal"), "would be lost");
        },
      }),
    ).rejects.toThrow(/has the wrong size.*put back|put back.*wrong size/u);

    expect(await snapshotDataDir(dataDir)).toEqual(before);
  });

  it("refuses and keeps an unexpected WAL file next to the restored database", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    const before = await snapshotDataDir(dataDir);

    await expect(
      restoreDbBackup(dataDir, BUNDLE, {
        afterInstall: async () => {
          await writeFile(join(dataDir, "bb.db-wal"), "not from the backup");
        },
      }),
    ).rejects.toThrow(
      /already has a -wal file.*put back|put back.*already has a -wal file/su,
    );

    expect(await snapshotDataDir(dataDir)).toEqual(before);
  });

  it("refuses while the server process runs and proceeds once it has exited", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    const before = await snapshotDataDir(dataDir);
    const runtime = {
      dataDir,
      entryPath: "/tmp/entry.js",
      serverUrl: "http://127.0.0.1:1",
      startedAt: "2026-01-01T00:00:00.000Z",
      surface: "cli",
      version: "1.0.0",
    };
    await writeBbAppRuntimeFile({ ...runtime, pid: process.pid });
    const beforeWithRuntime = await snapshotDataDir(dataDir);

    await expect(restoreDbBackup(dataDir, BUNDLE)).rejects.toThrow(
      /is running from .* \(pid \d+\)/u,
    );
    expect(await snapshotDataDir(dataDir)).toEqual(beforeWithRuntime);
    expect(beforeWithRuntime.size).toBeGreaterThan(before.size);

    const finished = spawnSync(process.execPath, ["-e", ""]);
    await writeBbAppRuntimeFile({ ...runtime, pid: finished.pid });
    await restoreDbBackup(dataDir, BUNDLE);
    expect(readMarker(join(dataDir, "bb.db"))).toBe("bundle");
  });

  it("restores a legacy database file and moves the current cold history aside", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeLegacy(dataDir, LEGACY);

    const result = await restoreDbBackup(dataDir, LEGACY);

    expect(result).toMatchObject({ coldFileCount: 0, format: "legacy" });
    expect(readMarker(join(dataDir, "bb.db"))).toBe("legacy");
    expect(existsSync(join(dataDir, "cold-history"))).toBe(false);
    expect(existsSync(join(dataDir, "bb.db-wal"))).toBe(false);
    expect(
      await readFile(
        join(rollbackOf(result), "cold-history", "thr_old", "old.jsonl.gz"),
        "utf8",
      ),
    ).toBe("old cold bytes");
    expect(readMarker(join(rollbackOf(result), "bb.db"))).toBe("current");
    expect(await readFile(join(rollbackOf(result), "bb.db-wal"), "utf8")).toBe(
      "current wal bytes",
    );
    expect(
      (await stat(join(formatDbBackupsDir(dataDir), LEGACY))).isFile(),
    ).toBe(true);
  });

  it("refuses a legacy file that references cold history it cannot contain", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeLegacy(dataDir, LEGACY, {
      references: ["cold-history/thr_x/x.jsonl.gz"],
    });
    const before = await snapshotDataDir(dataDir);

    await expect(restoreDbBackup(dataDir, LEGACY)).rejects.toThrow(
      /database-only backup does not contain/u,
    );

    expect(await snapshotDataDir(dataDir)).toEqual(before);
  });

  it("restores into a data directory that has no database or cold history yet", async () => {
    const dataDir = await tempDataDir();
    await writeBundle(dataDir, BUNDLE);

    const result = await restoreDbBackup(dataDir, BUNDLE);

    expect(readMarker(join(dataDir, "bb.db"))).toBe("bundle");
    expect(result.rollbackPath).toBeNull();
  });

  it("names the list command when the backup does not exist and changes nothing", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    const before = await snapshotDataDir(dataDir);

    await expect(restoreDbBackup(dataDir, "nope.bundle")).rejects.toThrow(
      /No database backup named nope\.bundle .* maintenance db-backups list/u,
    );

    expect(await snapshotDataDir(dataDir)).toEqual(before);
  });

  it("checks free space before copying anything", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    const before = await snapshotDataDir(dataDir);

    await expect(
      restoreDbBackup(dataDir, BUNDLE, { availableBytes: () => 10 }),
    ).rejects.toThrow(/needs \d+ bytes free .* 10 bytes are available/u);

    expect(await snapshotDataDir(dataDir)).toEqual(before);
  });
});

const repoRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const restoreChildScript = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "restore-child.fork.ts",
);

interface RestoreChild {
  exited: Promise<void>;
  kill: () => Promise<void>;
  pid: number;
}

async function startRestoreChild(
  dataDir: string,
  name: string,
  stopAt: "installed" | "moved" | "movedFirst" | "staged",
): Promise<RestoreChild> {
  const child = spawn(
    process.execPath,
    [
      "--conditions=source",
      "--import",
      "tsx",
      restoreChildScript,
      dataDir,
      name,
      stopAt,
    ],
    { cwd: repoRoot, stdio: ["ignore", "pipe", "inherit"] },
  );
  const exited = new Promise<void>((resolveExit) => {
    child.once("exit", () => resolveExit());
  });
  const holding = new Promise<void>((resolveHolding, rejectHolding) => {
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(`holding at ${stopAt}`)) {
        resolveHolding();
      }
    });
    child.once("exit", () =>
      rejectHolding(new Error("The restore child exited before it held")),
    );
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
  try {
    await holding;
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  return {
    exited,
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
    pid: child.pid ?? 0,
  };
}

async function listNames(dataDir: string): Promise<string[]> {
  return (await readdir(dataDir)).sort();
}

describe("an interrupted restore", () => {
  it.each(["staged", "moved", "installed"] as const)(
    "is undone by recovery after the restoring process is killed at %s, and the previous dataset is back exactly",
    async (stopAt) => {
      const dataDir = await tempDataDir();
      await writeCurrentDataset(dataDir);
      await writeBundle(dataDir, BUNDLE);
      const before = await snapshotDataDir(dataDir);
      const namesBefore = await listNames(dataDir);
      const child = await startRestoreChild(dataDir, BUNDLE, stopAt);
      const marker = readDbBackupRestoring(dataDir);
      expect(marker).toMatchObject({
        name: BUNDLE,
        phase: stopAt === "staged" ? "staging" : "swapping",
        pid: child.pid,
      });
      if (stopAt === "moved") {
        expect(existsSync(join(dataDir, "bb.db"))).toBe(false);
      }
      if (stopAt === "installed") {
        expect(readMarker(join(dataDir, "bb.db"))).toBe("bundle");
      }
      await child.kill();
      expect(describeDbRestoreBlockingStart(dataDir)).toBeNull();

      const messages: string[] = [];
      const result = await recoverInterruptedDbRestore(dataDir, (message) =>
        messages.push(message),
      );

      expect(result).toMatchObject({
        name: BUNDLE,
        phase: stopAt === "staged" ? "staging" : "swapping",
      });
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain(BUNDLE);
      expect(await snapshotDataDir(dataDir)).toEqual(before);
      expect(await listNames(dataDir)).toEqual(namesBefore);
      expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(false);
      expect(readMarker(join(dataDir, "bb.db"))).toBe("current");
      expect(await recoverInterruptedDbRestore(dataDir)).toBeNull();
    },
    120_000,
  );

  it("leaves no installed database or cold history behind when the data directory had none before", async () => {
    const dataDir = await tempDataDir();
    await writeBundle(dataDir, BUNDLE);
    await writeFile(join(dataDir, "config.json"), "{}");
    const child = await startRestoreChild(dataDir, BUNDLE, "installed");
    expect(readDbBackupRestoring(dataDir)?.moved).toEqual([]);
    expect(readDbBackupRestoring(dataDir)?.installs).toEqual([
      "bb.db",
      "cold-history",
    ]);
    await child.kill();

    await recoverInterruptedDbRestore(dataDir, () => undefined);

    expect(await listNames(dataDir)).toEqual(["config.json", "vbb"]);
  }, 120_000);

  it("is recovered by the next restore, which then completes", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    const child = await startRestoreChild(dataDir, BUNDLE, "moved");
    await child.kill();
    expect(existsSync(join(dataDir, "bb.db"))).toBe(false);

    const result = await restoreDbBackup(dataDir, BUNDLE);

    expect(readMarker(join(dataDir, "bb.db"))).toBe("bundle");
    expect(readMarker(join(rollbackOf(result), "bb.db"))).toBe("current");
    expect(await readdir(dataDir)).toEqual(
      expect.not.arrayContaining([expect.stringContaining("staging")]),
    );
  }, 120_000);

  it("is refused and left alone while the restoring process is alive, and proceeds once it has ended", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    const child = await startRestoreChild(dataDir, BUNDLE, "staged");
    try {
      expect(describeDbRestoreBlockingStart(dataDir)).toMatch(
        new RegExp(
          `restore of ${BUNDLE} is running .*Wait for it to finish`,
          "u",
        ),
      );
      await expect(recoverInterruptedDbRestore(dataDir)).rejects.toThrow(
        /is running/u,
      );
      await expect(restoreDbBackup(dataDir, BUNDLE)).rejects.toThrow(
        /is running/u,
      );
      expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(true);
    } finally {
      await child.kill();
    }

    expect(describeDbRestoreBlockingStart(dataDir)).toBeNull();
    await recoverInterruptedDbRestore(dataDir, () => undefined);
    expect(describeDbRestoreBlockingStart(dataDir)).toBeNull();
    await restoreDbBackup(dataDir, BUNDLE);
    expect(readMarker(join(dataDir, "bb.db"))).toBe("bundle");
  }, 120_000);

  it("refuses a restore marker it cannot trust and names the rollback path", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    const finished = spawnSync(process.execPath, ["-e", ""]);
    const rollbackPath = join(dataDir, "db-restore-rollback-x");
    writeDbBackupRestoring(dataDir, {
      bootedAt: readBootTimeMs(),
      installs: [],
      moved: ["../outside"],
      name: BUNDLE,
      phase: "swapping",
      pid: finished.pid,
      pidStartedAt: null,
      rollbackPath,
      stagingPath: join(dataDir, "db-restore-staging-x"),
    });
    const before = await snapshotDataDir(dataDir);

    const error = await recoverInterruptedDbRestore(dataDir).then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(rollbackPath);
    expect((error as Error).message).toContain("Do not start");
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(true);
    expect(await snapshotDataDir(dataDir)).toEqual(before);
  });

  it("removes staging directories that no live restore owns at the start of a restore", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    await mkdir(join(dataDir, "db-restore-staging-old", "cold-history"), {
      recursive: true,
    });
    await writeFile(join(dataDir, "db-restore-staging-old", "bb.db"), "x");

    await restoreDbBackup(dataDir, BUNDLE);

    expect(
      (await readdir(dataDir)).filter((entry) => entry.includes("staging")),
    ).toEqual([]);
  });

  it("checks again for a running bb right before it moves anything", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    const before = await snapshotDataDir(dataDir);

    await expect(
      restoreDbBackup(dataDir, BUNDLE, {
        afterStage: async () => {
          await writeBbAppRuntimeFile({
            dataDir,
            entryPath: "/tmp/entry.js",
            pid: process.pid,
            serverUrl: "http://127.0.0.1:1",
            startedAt: "2026-01-01T00:00:00.000Z",
            surface: "cli",
            version: "1.0.0",
          });
        },
      }),
    ).rejects.toThrow(/bb is running/u);

    await rm(join(dataDir, "app-runtime.json"), { force: true });
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(false);
    expect(
      (await readdir(dataDir)).filter((entry) =>
        entry.startsWith("db-restore-"),
      ),
    ).toEqual([]);
    const after = await snapshotDataDir(dataDir);
    for (const [path, content] of before) {
      expect(after.get(path), path).toBe(content);
    }
  });
});

describe("restore copies", () => {
  it("writes a restore record into the rollback directory and reports its path", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);

    const result = await restoreDbBackup(dataDir, BUNDLE);

    const record = JSON.parse(
      await readFile(join(result.rollbackPath ?? "", "restore.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(record).toMatchObject({
      name: BUNDLE,
      pid: process.pid,
      result: "restored",
    });
    expect(Number.isNaN(Date.parse(String(record.restoredAt)))).toBe(false);
    expect(readMarker(join(result.rollbackPath ?? "", "bb.db"))).toBe(
      "current",
    );
  });

  it("reports no rollback path and keeps no rollback directory when nothing was moved aside", async () => {
    const dataDir = await tempDataDir();
    await writeBundle(dataDir, BUNDLE);

    const result = await restoreDbBackup(dataDir, BUNDLE);

    expect(result.rollbackPath).toBeNull();
    expect(
      (await readdir(dataDir)).filter((entry) =>
        entry.startsWith("db-restore-"),
      ),
    ).toEqual([]);
    expect(listDbRestoreRollbacks(dataDir)).toEqual([]);
  });

  it("lists rollback copies with size and time, and prunes them but never the one a marker still needs", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    const first = await restoreDbBackup(dataDir, BUNDLE);
    const second = await restoreDbBackup(dataDir, BUNDLE);
    await mkdir(join(dataDir, "db-restore-rollback-keep"), { recursive: true });
    await symlink(dataDir, join(dataDir, "db-restore-rollback-link"));

    const listed = listDbRestoreRollbacks(dataDir);

    expect(listed.map((entry) => entry.path).sort()).toEqual(
      [
        first.rollbackPath ?? "",
        second.rollbackPath ?? "",
        join(dataDir, "db-restore-rollback-keep"),
      ].sort(),
    );
    expect(listed.every((entry) => entry.kind === "rollback")).toBe(true);
    expect(
      listed.find((entry) => entry.path === first.rollbackPath)?.sizeBytes,
    ).toBeGreaterThan(0);
    const finished = spawnSync(process.execPath, ["-e", ""]);
    writeDbBackupRestoring(dataDir, {
      bootedAt: readBootTimeMs(),
      installs: [],
      moved: [],
      name: BUNDLE,
      phase: "swapping",
      pid: finished.pid,
      pidStartedAt: null,
      rollbackPath: join(dataDir, "db-restore-rollback-keep"),
      stagingPath: join(dataDir, "db-restore-staging-keep"),
    });

    const removed = pruneDbRestoreRollbacks(dataDir);

    expect(removed.map((entry) => entry.path).sort()).toEqual(
      [first.rollbackPath ?? "", second.rollbackPath ?? ""].sort(),
    );
    expect(existsSync(join(dataDir, "db-restore-rollback-keep"))).toBe(true);
    expect(existsSync(join(dataDir, "db-restore-rollback-link"))).toBe(true);
    expect(existsSync(join(dataDir, "bb.db"))).toBe(true);
  });
});

describe("backups that contain symbolic links", () => {
  it("does not list a backup entry that is a symbolic link, so it cannot be restored", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    const elsewhere = join(dataDir, "elsewhere.db");
    createDatabase(elsewhere, "linked");
    await mkdir(formatDbBackupsDir(dataDir), { recursive: true });
    await symlink(elsewhere, join(formatDbBackupsDir(dataDir), LEGACY));
    await symlink(dataDir, join(formatDbBackupsDir(dataDir), BUNDLE));
    const before = await snapshotDataDir(dataDir);

    expect(listDbBackups(dataDir)).toEqual([]);
    await expect(restoreDbBackup(dataDir, LEGACY)).rejects.toThrow(
      /No database backup named/u,
    );
    await expect(restoreDbBackup(dataDir, BUNDLE)).rejects.toThrow(
      /No database backup named/u,
    );
    expect(await snapshotDataDir(dataDir)).toEqual(before);
  });

  it.each([
    [
      "a cold file that is a symbolic link",
      async (bundle: string) => {
        const target = join(bundle, "..", "outside-cold");
        await writeFile(target, "new cold bytes");
        await rm(join(bundle, ...COLD_PATH.split("/")));
        await symlink(target, join(bundle, ...COLD_PATH.split("/")));
      },
    ],
    [
      "a cold-history directory that is a symbolic link",
      async (bundle: string) => {
        const outside = join(bundle, "..", "outside-dir");
        await rename(join(bundle, "cold-history"), outside);
        await symlink(outside, join(bundle, "cold-history"));
      },
    ],
    [
      "a manifest that is a symbolic link",
      async (bundle: string) => {
        const outside = join(bundle, "..", "outside-manifest.json");
        await rename(join(bundle, "manifest.json"), outside);
        await symlink(outside, join(bundle, "manifest.json"));
      },
    ],
    [
      "a database that is a symbolic link",
      async (bundle: string) => {
        const outside = join(bundle, "..", "outside.db");
        await rename(join(bundle, "bb.db"), outside);
        await symlink(outside, join(bundle, "bb.db"));
      },
    ],
  ])("refuses a bundle with %s and changes nothing", async (_label, damage) => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    const bundle = await writeBundle(dataDir, BUNDLE);
    await damage(bundle);
    const before = await snapshotDataDir(dataDir);

    await expect(restoreDbBackup(dataDir, BUNDLE)).rejects.toThrow(
      /not a regular file|symbolic link/u,
    );

    expect(await snapshotDataDir(dataDir)).toEqual(before);
    expect(
      (await readdir(dataDir)).filter((entry) =>
        entry.startsWith("db-restore-"),
      ),
    ).toEqual([]);
  });
});

describe("undoing a restore that stopped between two renames", () => {
  it("keeps the original WAL in place when renaming it fails after the database was moved aside", async () => {
    const dataDir = await tempDataDir();
    const committed = await writeWalDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    const before = await snapshotDataDir(dataDir);

    await expect(
      restoreDbBackup(dataDir, BUNDLE, {
        afterMoveAsideEntry: (name) => {
          if (name === "bb.db") {
            throw new Error("EPERM: bb.db-wal is locked");
          }
        },
      }),
    ).rejects.toThrow(/previous data was put back/u);

    expect(await snapshotDataDir(dataDir)).toEqual(before);
    expect(readMarkerValues(join(dataDir, "bb.db"))).toEqual(committed);
  });

  it("removes a sidecar the restore itself created next to the installed database", async () => {
    const dataDir = await tempDataDir();
    createDatabase(join(dataDir, "bb.db"), "current");
    await writeBundle(dataDir, BUNDLE);
    const before = await snapshotDataDir(dataDir);

    await expect(
      restoreDbBackup(dataDir, BUNDLE, {
        afterInstall: async () => {
          await writeFile(join(dataDir, "bb.db-wal"), "created by the restore");
        },
      }),
    ).rejects.toThrow(/previous data was put back/u);

    expect(await snapshotDataDir(dataDir)).toEqual(before);
  });

  it("brings the original database and WAL back when the restoring process is killed between the two renames", async () => {
    const dataDir = await tempDataDir();
    const committed = await writeWalDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    const before = await snapshotDataDir(dataDir);
    const child = await startRestoreChild(dataDir, BUNDLE, "movedFirst");
    expect(existsSync(join(dataDir, "bb.db"))).toBe(false);
    expect(existsSync(join(dataDir, "bb.db-wal"))).toBe(true);
    await child.kill();

    await recoverInterruptedDbRestore(dataDir, () => undefined);

    expect(await snapshotDataDir(dataDir)).toEqual(before);
    expect(readMarkerValues(join(dataDir, "bb.db"))).toEqual(committed);
  }, 120_000);
});

describe("restore marker ownership", () => {
  const ownMarker = (
    dataDir: string,
    owner: { bootedAt: number; pid: number; pidStartedAt: string | null },
  ) => ({
    ...owner,
    installs: [],
    moved: [],
    name: BUNDLE,
    phase: "staging" as const,
    rollbackPath: join(dataDir, "db-restore-rollback-own"),
    stagingPath: join(dataDir, "db-restore-staging-own"),
  });

  it("treats a marker whose pid now belongs to a different process as dead and recovers it", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    const own = readOwnDbBackupRestoreOwner();
    expect(own.pidStartedAt).not.toBeNull();
    await mkdir(join(dataDir, "db-restore-staging-own"));
    writeDbBackupRestoring(
      dataDir,
      ownMarker(dataDir, {
        ...own,
        pidStartedAt: new Date(
          Date.parse(own.pidStartedAt ?? "") - 3_600_000,
        ).toISOString(),
      }),
    );

    expect(describeDbRestoreBlockingStart(dataDir)).toBeNull();
    const result = await recoverInterruptedDbRestore(dataDir, () => undefined);

    expect(result?.name).toBe(BUNDLE);
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(false);
    expect(existsSync(join(dataDir, "db-restore-staging-own"))).toBe(false);
  });

  it("treats a marker of the current matching process as live and names the pid and the manual step", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await mkdir(join(dataDir, "db-restore-staging-own"));
    writeDbBackupRestoring(
      dataDir,
      ownMarker(dataDir, readOwnDbBackupRestoreOwner()),
    );

    const live = describeDbRestoreBlockingStart(dataDir);
    expect(live).toContain(BUNDLE);
    expect(live).toContain(`pid ${String(process.pid)}`);
    expect(live).toContain(`ps -p ${String(process.pid)}`);
    expect(live).toContain(formatDbBackupRestoringPath(dataDir));
    await expect(recoverInterruptedDbRestore(dataDir)).rejects.toThrow(
      /pid \d+/u,
    );
    await expect(restoreDbBackup(dataDir, BUNDLE)).rejects.toThrow(/pid \d+/u);
    expect(existsSync(join(dataDir, "db-restore-staging-own"))).toBe(true);
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(true);
  });

  it("classifies the three identity states from injected process readers", () => {
    const base = {
      bootedAt: 1_000_000_000_000,
      installs: [],
      moved: [],
      name: BUNDLE,
      phase: "staging" as const,
      pid: 4242,
      pidStartedAt: "2026-11-12T01:00:00.000Z",
      rollbackPath: "/data/db-restore-rollback-x",
      stagingPath: "/data/db-restore-staging-x",
    };
    const probe = (
      overrides: Partial<{
        bootedAt: number;
        running: boolean;
        startedAt: string | null;
      }> = {},
    ) => ({
      isProcessRunning: () => overrides.running ?? true,
      readBootTimeMs: () => overrides.bootedAt ?? base.bootedAt,
      readProcessStartedAt: () =>
        overrides.startedAt === undefined
          ? base.pidStartedAt
          : overrides.startedAt,
    });

    expect(classifyDbBackupRestoring(base, probe())).toBe("live");
    expect(classifyDbBackupRestoring(base, probe({ running: false }))).toBe(
      "dead",
    );
    expect(
      classifyDbBackupRestoring(
        base,
        probe({ startedAt: "2026-11-12T02:00:00.000Z" }),
      ),
    ).toBe("dead");
    expect(
      classifyDbBackupRestoring(
        base,
        probe({ bootedAt: base.bootedAt + 3_600_000 }),
      ),
    ).toBe("dead");
    expect(classifyDbBackupRestoring(base, probe({ startedAt: null }))).toBe(
      "unknown",
    );
    expect(
      classifyDbBackupRestoring({ ...base, pidStartedAt: null }, probe()),
    ).toBe("unknown");
    expect(
      classifyDbBackupRestoring(
        { ...base, pidStartedAt: null },
        probe({ bootedAt: base.bootedAt + 3_600_000 }),
      ),
    ).toBe("dead");
    expect(
      classifyDbBackupRestoring(
        { ...base, pidStartedAt: null },
        probe({ running: false }),
      ),
    ).toBe("dead");
  });

  it("never lets the boot time prove a marker live when the start time is unknown", () => {
    const marker = {
      bootedAt: readBootTimeMs(),
      installs: [],
      moved: [],
      name: BUNDLE,
      phase: "staging" as const,
      pid: process.pid,
      pidStartedAt: null,
      rollbackPath: "/data/db-restore-rollback-x",
      stagingPath: "/data/db-restore-staging-x",
    };
    expect(classifyDbBackupRestoring(marker)).toBe("unknown");
  });

  it("refuses start and names the check and recover command when the identity is unknown", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await mkdir(join(dataDir, "db-restore-staging-own"));
    writeDbBackupRestoring(
      dataDir,
      ownMarker(dataDir, {
        bootedAt: readBootTimeMs(),
        pid: process.pid,
        pidStartedAt: null,
      }),
    );

    const refusal = describeDbRestoreBlockingStart(dataDir);

    expect(refusal).toContain(
      `identity of pid ${String(process.pid)} could not be checked`,
    );
    expect(refusal).toContain(
      process.platform === "win32"
        ? `tasklist /FI "PID eq ${String(process.pid)}"`
        : `ps -p ${String(process.pid)} -o command=`,
    );
    expect(refusal).toContain("maintenance db-backups recover --force");
    expect(refusal).toContain(formatDbBackupRestoringPath(dataDir));
    await expect(restoreDbBackup(dataDir, BUNDLE)).rejects.toThrow(
      /could not be checked/u,
    );
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(true);
    expect(existsSync(join(dataDir, "db-restore-staging-own"))).toBe(true);
    expect(listDbBackupNamesInUse(dataDir).has(BUNDLE)).toBe(true);
  });

  it("recovers an unknown marker only with force", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await mkdir(join(dataDir, "db-restore-staging-own"));
    writeDbBackupRestoring(
      dataDir,
      ownMarker(dataDir, {
        bootedAt: readBootTimeMs(),
        pid: process.pid,
        pidStartedAt: null,
      }),
    );

    await expect(recoverInterruptedDbRestore(dataDir)).rejects.toThrow(
      /could not be checked/u,
    );
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(true);

    const result = await recoverInterruptedDbRestore(dataDir, () => undefined, {
      forceUnknown: true,
    });

    expect(result).toMatchObject({
      identity: "unknown",
      name: BUNDLE,
      pid: process.pid,
    });
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(false);
    expect(existsSync(join(dataDir, "db-restore-staging-own"))).toBe(false);
    expect(describeDbRestoreBlockingStart(dataDir)).toBeNull();
  });

  it("recovers a dead marker without force and reports the identity as dead", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    const finished = spawnSync(process.execPath, ["-e", ""]);
    await mkdir(join(dataDir, "db-restore-staging-own"));
    writeDbBackupRestoring(
      dataDir,
      ownMarker(dataDir, {
        bootedAt: readBootTimeMs(),
        pid: finished.pid,
        pidStartedAt: null,
      }),
    );

    const result = await recoverInterruptedDbRestore(dataDir, () => undefined);

    expect(result).toMatchObject({ identity: "dead", pid: finished.pid });
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(false);
  });

  it("refuses to recover a live marker even with force", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await mkdir(join(dataDir, "db-restore-staging-own"));
    writeDbBackupRestoring(
      dataDir,
      ownMarker(dataDir, readOwnDbBackupRestoreOwner()),
    );

    await expect(
      recoverInterruptedDbRestore(dataDir, () => undefined, {
        forceUnknown: true,
      }),
    ).rejects.toThrow(/is running/u);
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(true);
    expect(existsSync(join(dataDir, "db-restore-staging-own"))).toBe(true);
  });

  it("reads the start time of the running process from the operating system", () => {
    if (process.platform === "win32") {
      return;
    }
    const startedAt = readProcessStartedAt(process.pid);
    expect(startedAt).not.toBeNull();
    expect(Date.parse(startedAt ?? "")).toBeLessThanOrEqual(Date.now());
    const finished = spawnSync(process.execPath, ["-e", ""]);
    expect(readProcessStartedAt(finished.pid)).toBeNull();
  });

  it("reads a Windows start time from captured PowerShell output and treats a missing process as no start time", () => {
    expect(parseProcessStartTime("2026-11-12T02:18:57.1234567Z\r\n")).toBe(
      "2026-11-12T02:18:57.123Z",
    );
    expect(parseProcessStartTime("")).toBeNull();
    expect(
      parseProcessStartTime(
        "Get-Process : Cannot find a process with the process identifier 4242.",
      ),
    ).toBeNull();
  });

  it("builds the Windows command without a shell and with the pid and the error action", () => {
    const command = buildProcessStartTimeCommand(4242, "win32");

    expect(command.command).toBe("powershell.exe");
    expect(command.args.slice(0, 3)).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-Command",
    ]);
    expect(command.args[3]).toContain("Get-Process -Id 4242 -ErrorAction Stop");
    expect(command.args[3]).toContain("ToUniversalTime().ToString('o')");
    expect(buildProcessStartTimeCommand(4242, "darwin")).toEqual({
      args: ["-o", "lstart=", "-p", "4242"],
      command: "ps",
    });
  });

  it("returns no start time when the Windows tool is unavailable", () => {
    if (process.platform === "win32") {
      return;
    }

    expect(readProcessStartedAt(process.pid, "win32")).toBeNull();
  });

  it("creates the marker exclusively", async () => {
    const dataDir = await tempDataDir();
    const marker = ownMarker(dataDir, readOwnDbBackupRestoreOwner());
    createDbBackupRestoring(dataDir, marker);

    expect(() => createDbBackupRestoring(dataDir, marker)).toThrow(/EEXIST/u);
  });

  it("refuses a restore whose marker slot was taken by a live restore after its own check, and keeps that restore's staging directory", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    await mkdir(join(dataDir, "db-restore-staging-own"));
    const before = await snapshotDataDir(dataDir);

    await expect(
      restoreDbBackup(dataDir, BUNDLE, {
        beforeMarker: () => {
          createDbBackupRestoring(
            dataDir,
            ownMarker(dataDir, readOwnDbBackupRestoreOwner()),
          );
        },
      }),
    ).rejects.toThrow(/is running/u);

    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(true);
    expect(existsSync(join(dataDir, "db-restore-staging-own"))).toBe(true);
    await rm(formatDbBackupRestoringPath(dataDir));
    expect(await snapshotDataDir(dataDir)).toEqual(before);
  });

  it("recovers a dead marker that appears after its own check, then completes", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    const finished = spawnSync(process.execPath, ["-e", ""]);

    await restoreDbBackup(dataDir, BUNDLE, {
      beforeMarker: () => {
        createDbBackupRestoring(
          dataDir,
          ownMarker(dataDir, {
            bootedAt: readBootTimeMs(),
            pid: finished.pid,
            pidStartedAt: null,
          }),
        );
      },
    });

    expect(readMarker(join(dataDir, "bb.db"))).toBe("bundle");
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(false);
  });

  it("removes only staging directories that no live restore owns", async () => {
    const dataDir = await tempDataDir();
    await writeCurrentDataset(dataDir);
    await writeBundle(dataDir, BUNDLE);
    await mkdir(join(dataDir, "db-restore-staging-orphan"));

    await restoreDbBackup(dataDir, BUNDLE);

    expect(
      (await readdir(dataDir)).filter((entry) => entry.includes("staging")),
    ).toEqual([]);
  });
});
