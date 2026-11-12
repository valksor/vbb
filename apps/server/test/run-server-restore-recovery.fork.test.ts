import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatDbBackupRestoringPath,
  readBootTimeMs,
  readOwnDbBackupRestoreOwner,
  writeDbBackupRestoring,
  type DbBackupRestoringMarker,
} from "@bb/config/db-backups";
import { loadServerConfig } from "@bb/config/server";
import { createConnection, migrate } from "@bb/db";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@bb/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@bb/logger")>()),
  createLogger: () => pino({ level: "silent" }),
}));

vi.mock(
  "../src/services/server-move/pending-boot.js",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../src/services/server-move/pending-boot.js")
    >()),
    applyServerImportAtBoot: () => {
      throw new Error("start proceeded past restore recovery");
    },
  }),
);

const { runServer } = await import("../src/start-server.js");

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function makeDataDir(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), "vbb-restore-start-"));
  cleanups.push(() => rm(dataDir, { force: true, recursive: true }));
  return dataDir;
}

async function leaveInterruptedRestore(
  dataDir: string,
  owner: Pick<DbBackupRestoringMarker, "bootedAt" | "pid" | "pidStartedAt">,
): Promise<{ rollbackPath: string; stagingPath: string }> {
  const rollbackPath = join(dataDir, "db-restore-rollback-20260101T000000Z-aa");
  const stagingPath = join(dataDir, "db-restore-staging-20260101T000000Z-aa");
  await mkdir(rollbackPath);
  await mkdir(stagingPath);
  const original = createConnection(join(rollbackPath, "bb.db"));
  migrate(original);
  original.$client.close();
  await writeFile(
    join(dataDir, "bb.db"),
    "installed by the interrupted restore",
  );
  writeDbBackupRestoring(dataDir, {
    ...owner,
    installs: ["bb.db"],
    moved: ["bb.db"],
    name: "bb-pre-vbb-20260101T000000Z.bundle",
    phase: "swapping",
    rollbackPath,
    stagingPath,
  });
  return { rollbackPath, stagingPath };
}

describe("server start with an interrupted database restore", () => {
  it("refuses while a live restore owns the marker and proceeds after recovery once the marker is dead", async () => {
    const dataDir = await makeDataDir();
    const serverConfig = loadServerConfig({
      env: { BB_DATA_DIR: dataDir, NODE_ENV: "production" },
    });
    const { rollbackPath, stagingPath } = await leaveInterruptedRestore(
      dataDir,
      readOwnDbBackupRestoreOwner(),
    );

    await expect(runServer(serverConfig)).rejects.toThrow(
      /restore of bb-pre-vbb-20260101T000000Z\.bundle is running .*pid \d+/u,
    );

    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(true);
    expect(existsSync(stagingPath)).toBe(true);
    expect(existsSync(rollbackPath)).toBe(true);

    const leftoverExport = join(dataDir, "server-export", "killed", "snapshot");
    await mkdir(leftoverExport, { recursive: true });
    await writeFile(join(leftoverExport, "cold.jsonl.gz"), "cold bytes");
    const finished = spawnSync(process.execPath, ["-e", ""]);
    writeDbBackupRestoring(dataDir, {
      bootedAt: readBootTimeMs(),
      installs: ["bb.db"],
      moved: ["bb.db"],
      name: "bb-pre-vbb-20260101T000000Z.bundle",
      phase: "swapping",
      pid: finished.pid,
      pidStartedAt: null,
      rollbackPath,
      stagingPath,
    });

    await expect(runServer(serverConfig)).rejects.toThrow(
      "start proceeded past restore recovery",
    );

    expect(existsSync(join(dataDir, "server-export"))).toBe(false);
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(false);
    expect(existsSync(stagingPath)).toBe(false);
    expect(existsSync(rollbackPath)).toBe(false);
    const recovered = createConnection(serverConfig.databasePath);
    expect(
      recovered.$client
        .prepare("select count(*) as count from __drizzle_migrations")
        .get(),
    ).toMatchObject({ count: expect.any(Number) });
    recovered.$client.close();
  }, 60_000);

  it("refuses and leaves the data alone when the identity of the restoring process cannot be checked", async () => {
    const dataDir = await makeDataDir();
    const serverConfig = loadServerConfig({
      env: { BB_DATA_DIR: dataDir, NODE_ENV: "production" },
    });
    const { rollbackPath, stagingPath } = await leaveInterruptedRestore(
      dataDir,
      {
        bootedAt: readBootTimeMs(),
        pid: process.pid,
        pidStartedAt: null,
      },
    );

    await expect(runServer(serverConfig)).rejects.toThrow(
      new RegExp(
        `identity of pid ${String(process.pid)} could not be checked.*maintenance db-backups recover --force`,
        "u",
      ),
    );

    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(true);
    expect(existsSync(stagingPath)).toBe(true);
    expect(existsSync(rollbackPath)).toBe(true);
  }, 60_000);
});
