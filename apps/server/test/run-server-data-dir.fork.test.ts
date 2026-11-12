import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { readdir, readFile, mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection, migrate } from "@bb/db";
import { findServerUsingDataDir } from "@bb/config/admin-socket-fork";
import { loadServerConfig } from "@bb/config/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAdminServer } from "../src/admin-server.js";
import { runServer } from "../src/start-server.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function makeDataDir(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), "vbb-data-dir-guard-"));
  cleanups.push(() => rm(dataDir, { force: true, recursive: true }));
  return dataDir;
}

async function startLiveAdminServer(dataDir: string): Promise<void> {
  const handle = await startAdminServer({
    connectedHostIds: () => [],
    dataDir,
    releaseIdentity: "/srv/releases/candidate",
    service: {
      acquire: vi.fn(),
      release: vi.fn(),
      renew: vi.fn(),
      seal: vi.fn(),
      status: vi.fn(),
      transition: vi.fn(),
    },
  });
  cleanups.push(() => handle.close());
}

async function leaveStaleSocket(dataDir: string): Promise<void> {
  const socketPath = join(dataDir, "admin", "maintenance.sock");
  await mkdir(join(dataDir, "admin"), { mode: 0o700, recursive: true });
  const child = spawn(
    process.execPath,
    [
      "-e",
      `require("node:net").createServer().listen(process.argv[1], () => console.log("ready"))`,
      socketPath,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", () => resolve());
  });
  const exited = new Promise<void>((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
}

async function snapshot(dataDir: string, databasePath: string) {
  const entries = (await readdir(dataDir, { recursive: true })).sort();
  const database = createHash("sha256")
    .update(await readFile(databasePath))
    .digest("hex");
  return { database, entries };
}

describe("server start on a data directory another server holds", () => {
  it("refuses before any database work and changes nothing", async () => {
    const dataDir = await makeDataDir();
    const serverConfig = loadServerConfig({
      env: { BB_DATA_DIR: dataDir, NODE_ENV: "production" },
    });
    const db = createConnection(serverConfig.databasePath);
    migrate(db);
    const migrationRows = db.$client
      .prepare("select count(*) as count from __drizzle_migrations")
      .get();
    db.$client.close();
    await startLiveAdminServer(dataDir);
    const before = await snapshot(dataDir, serverConfig.databasePath);

    await expect(runServer(serverConfig)).rejects.toThrow(
      `Another server is using this data directory (${dataDir}). Quit it first, then start vbb.`,
    );

    expect(await snapshot(dataDir, serverConfig.databasePath)).toEqual(before);
    const after = createConnection(serverConfig.databasePath);
    expect(
      after.$client
        .prepare("select count(*) as count from __drizzle_migrations")
        .get(),
    ).toEqual(migrationRows);
    after.$client.close();
  }, 60_000);

  it("reports a live socket and ignores a missing or stale one", async () => {
    const missing = await makeDataDir();
    expect(await findServerUsingDataDir(missing)).toBeNull();

    const stale = await makeDataDir();
    await leaveStaleSocket(stale);
    expect(await findServerUsingDataDir(stale)).toBeNull();
    await expect(
      startLiveAdminServer(stale).then(() => findServerUsingDataDir(stale)),
    ).resolves.toContain("Another server is using this data directory");
  }, 30_000);
});
