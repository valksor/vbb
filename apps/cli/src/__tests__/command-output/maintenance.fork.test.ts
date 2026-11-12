import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { writeBbAppRuntimeFile } from "@bb/config/app-runtime-file";
import {
  formatDbBackupRestoringPath,
  formatDbBackupsDir,
  formatUtcStamp,
  readBootTimeMs,
  readOwnDbBackupRestoreOwner,
  writeDbBackupRestoring,
  type DbBackupRestoringMarker,
} from "@bb/config/db-backups";
import {
  collectLogLines,
  collectLogPayloads,
  getHelpOutput,
  runCommand,
  setupCommandOutputTestEnvironment,
  type CommandRegistrar,
} from "../helpers/command-output-harness.js";
import { registerMaintenanceCommands } from "../../commands/maintenance.js";
import { vi } from "vitest";

setupCommandOutputTestEnvironment();

const register: CommandRegistrar = (program) =>
  registerMaintenanceCommands(program);
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { force: true, recursive: true });
  }
});

async function seedBackups(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), "vbb-db-backups-cli-"));
  tempDirs.push(dataDir);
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
      `bb-${stamp("2026-02-01T00:00:00Z")}-0158_sudden_goliath.db`,
    ),
    "rolling",
  );
  return dataDir;
}

describe("vbb maintenance db-backups", () => {
  it("is listed with list and prune", async () => {
    const output = await getHelpOutput(["maintenance", "db-backups"], register);
    expect(output).toContain("list");
    expect(output).toContain("prune");
    expect(output).toContain("restore");
    expect(output).toContain("recover");
    const prune = await getHelpOutput(
      ["maintenance", "db-backups", "prune"],
      register,
    );
    expect(prune).toContain("--include-pinned");
  });

  it("lists name, size, date, kind, and format without a running server", async () => {
    const dataDir = await seedBackups();

    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "list"],
      register,
    );

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^bb-pre-vbb-\d{8}T\d{6}Z\.db {2}0\.00 GB {2}2026-01-01T00:00:00\.000Z {2}pinned {2}legacy$/u,
    );
    expect(lines[1]).toMatch(/0158_sudden_goliath\.db .* rolling {2}legacy$/u);
  });

  it("prints JSON", async () => {
    const dataDir = await seedBackups();

    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "list", "--json"],
      register,
    );

    const [payload] = collectLogPayloads(vi.mocked(console.log));
    const parsed = JSON.parse(String(payload)) as {
      format: string;
      kind: string;
      sizeBytes: number;
    }[];
    expect(
      parsed.map((entry) => [entry.kind, entry.format, entry.sizeBytes]),
    ).toEqual([
      ["pinned", "legacy", 6],
      ["rolling", "legacy", 7],
    ]);
  });

  it("lists a bundle with its total size beside legacy files and prunes it as one unit", async () => {
    const dataDir = await seedBackups();
    const directory = formatDbBackupsDir(dataDir);
    const bundle = join(
      directory,
      `bb-${formatUtcStamp(new Date("2026-03-01T00:00:00Z"))}-0163_cold.bundle`,
    );
    await mkdir(join(bundle, "cold-history", "thr_1"), { recursive: true });
    await writeFile(join(bundle, "bb.db"), "12345");
    await writeFile(
      join(bundle, "cold-history", "thr_1", "a.jsonl.gz"),
      "1234567",
    );

    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "list", "--json"],
      register,
    );
    const [payload] = collectLogPayloads(vi.mocked(console.log));
    const parsed = JSON.parse(String(payload)) as {
      format: string;
      kind: string;
      sizeBytes: number;
    }[];
    expect(
      parsed.map((entry) => [entry.kind, entry.format, entry.sizeBytes]),
    ).toEqual([
      ["pinned", "legacy", 6],
      ["rolling", "legacy", 7],
      ["rolling", "bundle", 12],
    ]);

    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "prune"],
      register,
    );
    expect(await readdir(directory)).toHaveLength(1);
  });

  it("prunes rolling copies, and the pinned copy only with --include-pinned", async () => {
    const dataDir = await seedBackups();
    const directory = formatDbBackupsDir(dataDir);

    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "prune"],
      register,
    );
    expect(await readdir(directory)).toHaveLength(1);
    expect((await readdir(directory))[0]).toMatch(/^bb-pre-vbb-/u);

    await runCommand(
      [
        "maintenance",
        "--data-dir",
        dataDir,
        "db-backups",
        "prune",
        "--include-pinned",
      ],
      register,
    );
    expect(await readdir(directory)).toEqual([]);
  });

  it("says so when there are no backups, for list and prune, and prints no extra line in JSON", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "vbb-db-backups-cli-"));
    tempDirs.push(dataDir);
    const message = `No database backups in ${formatDbBackupsDir(dataDir)}.`;

    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "list"],
      register,
    );
    expect(collectLogLines(vi.mocked(console.log))).toEqual([message]);

    vi.mocked(console.log).mockClear();
    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "prune"],
      register,
    );
    expect(collectLogLines(vi.mocked(console.log))).toEqual([message]);

    vi.mocked(console.log).mockClear();
    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "list", "--json"],
      register,
    );
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual(["[]"]);
  });

  it("names the pinned copy that remains when prune removes nothing", async () => {
    const dataDir = await seedBackups();
    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "prune"],
      register,
    );
    vi.mocked(console.log).mockClear();

    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "prune"],
      register,
    );

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^No rolling database backups to delete\. The pinned copy bb-pre-vbb-\d{8}T\d{6}Z\.db remains; add --include-pinned to delete it\.$/u,
    );
  });
});

function writeSqlite(path: string, marker: string): void {
  const database = new DatabaseSync(path);
  try {
    database.exec("CREATE TABLE marker (value TEXT NOT NULL)");
    database.prepare("INSERT INTO marker (value) VALUES (?)").run(marker);
  } finally {
    database.close();
  }
}

function readMarker(path: string): string {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return String(database.prepare("SELECT value FROM marker").get()?.value);
  } finally {
    database.close();
  }
}

async function seedRestorable(): Promise<{ dataDir: string; name: string }> {
  const dataDir = await mkdtemp(join(tmpdir(), "vbb-db-restore-cli-"));
  tempDirs.push(dataDir);
  const directory = formatDbBackupsDir(dataDir);
  await mkdir(directory, { recursive: true });
  const name = `bb-pre-vbb-${formatUtcStamp(new Date("2026-01-01T00:00:00Z"))}.db`;
  writeSqlite(join(directory, name), "backup");
  writeSqlite(join(dataDir, "bb.db"), "current");
  return { dataDir, name };
}

describe("vbb maintenance db-backups restore", () => {
  it("restores a backup, prints where the rollback is, and prints JSON on request", async () => {
    const { dataDir, name } = await seedRestorable();

    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "restore", name],
      register,
    );

    expect(readMarker(join(dataDir, "bb.db"))).toBe("backup");
    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(
      `Restored ${name} (legacy) into ${dataDir}, including 0 cold history file(s).`,
    );
    expect(lines[1]).toBe(
      `Threads that you deleted after ${name} was taken are back, with their cold history.`,
    );
    const rollback = (await readdir(dataDir)).find((entry) =>
      entry.startsWith("db-restore-rollback-"),
    );
    expect(rollback).toBeDefined();
    expect(lines[2]).toBe(
      `The previous database and cold history are in ${join(dataDir, rollback ?? "")}. vbb maintenance db-backups list shows it, and vbb maintenance db-backups prune --include-rollbacks removes it.`,
    );
    const record = JSON.parse(
      await readFile(join(dataDir, rollback ?? "", "restore.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(record).toMatchObject({
      name,
      pid: process.pid,
      result: "restored",
    });
    expect(typeof record.restoredAt).toBe("string");
    expect(readMarker(join(dataDir, rollback ?? "", "bb.db"))).toBe("current");

    vi.mocked(console.log).mockClear();
    await runCommand(
      [
        "maintenance",
        "--data-dir",
        dataDir,
        "db-backups",
        "restore",
        name,
        "--json",
      ],
      register,
    );
    const [payload] = collectLogPayloads(vi.mocked(console.log));
    expect(JSON.parse(String(payload))).toMatchObject({
      coldFileCount: 0,
      format: "legacy",
      name,
    });
  });

  it("lists the rollback copy, keeps it on a plain prune, and removes it with --include-rollbacks", async () => {
    const { dataDir, name } = await seedRestorable();
    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "restore", name],
      register,
    );
    vi.mocked(console.log).mockClear();

    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "list", "--json"],
      register,
    );
    const [listed] = collectLogPayloads(vi.mocked(console.log));
    const entries = JSON.parse(String(listed)) as {
      kind: string;
      name: string;
      sizeBytes: number;
    }[];
    const rollback = entries.find((entry) => entry.kind === "rollback");
    expect(rollback?.name).toMatch(/^db-restore-rollback-/u);
    expect(rollback?.sizeBytes).toBeGreaterThan(0);

    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "prune"],
      register,
    );
    expect(await readdir(dataDir)).toContain(rollback?.name);

    vi.mocked(console.log).mockClear();
    await runCommand(
      [
        "maintenance",
        "--data-dir",
        dataDir,
        "db-backups",
        "prune",
        "--include-rollbacks",
      ],
      register,
    );
    expect(collectLogLines(vi.mocked(console.log))).toEqual([
      `Deleted ${rollback?.name}`,
    ]);
    expect(await readdir(dataDir)).not.toContain(rollback?.name);
  });

  it("prints no rollback path and no deleted-threads warning when the data directory had nothing to move aside", async () => {
    const { dataDir, name } = await seedRestorable();
    await rm(join(dataDir, "bb.db"));

    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "restore", name],
      register,
    );

    expect(readMarker(join(dataDir, "bb.db"))).toBe("backup");
    expect(collectLogLines(vi.mocked(console.log))).toEqual([
      `Restored ${name} (legacy) into ${dataDir}, including 0 cold history file(s).`,
    ]);
    expect(
      (await readdir(dataDir)).filter((entry) =>
        entry.startsWith("db-restore-rollback-"),
      ),
    ).toEqual([]);
  });

  it("refuses while the server runs and leaves the database alone", async () => {
    const { dataDir, name } = await seedRestorable();
    await writeBbAppRuntimeFile({
      dataDir,
      entryPath: "/tmp/entry.js",
      pid: process.pid,
      serverUrl: "http://127.0.0.1:1",
      startedAt: "2026-01-01T00:00:00.000Z",
      surface: "cli",
      version: "1.0.0",
    });

    await expect(
      runCommand(
        ["maintenance", "--data-dir", dataDir, "db-backups", "restore", name],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(collectLogPayloads(vi.mocked(console.error))[0]).toMatch(
      /^Error: bb is running from .* \(pid \d+\)\./u,
    );
    expect(readMarker(join(dataDir, "bb.db"))).toBe("current");
  });

  it("reports an unknown backup name", async () => {
    const { dataDir } = await seedRestorable();

    await expect(
      runCommand(
        [
          "maintenance",
          "--data-dir",
          dataDir,
          "db-backups",
          "restore",
          "nope.db",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(collectLogPayloads(vi.mocked(console.error))[0]).toContain(
      "No database backup named nope.db",
    );
  });
});

describe("vbb maintenance db-backups recover", () => {
  async function leaveMarker(
    owner: Pick<DbBackupRestoringMarker, "bootedAt" | "pid" | "pidStartedAt">,
  ): Promise<string> {
    const { dataDir } = await seedRestorable();
    const stagingPath = join(dataDir, "db-restore-staging-x");
    await mkdir(stagingPath);
    writeDbBackupRestoring(dataDir, {
      ...owner,
      installs: [],
      moved: [],
      name: "bb-pre-vbb-20260101T000000Z.db",
      phase: "staging",
      rollbackPath: join(dataDir, "db-restore-rollback-x"),
      stagingPath,
    });
    return dataDir;
  }

  it("says there is nothing to recover when no restore was interrupted", async () => {
    const { dataDir } = await seedRestorable();

    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "recover"],
      register,
    );

    expect(collectLogLines(vi.mocked(console.log))).toEqual([
      `No interrupted restore to recover in ${dataDir}.`,
    ]);
  });

  it("refuses an unknown restore identity without --force and recovers with it", async () => {
    const dataDir = await leaveMarker({
      bootedAt: readBootTimeMs(),
      pid: process.pid,
      pidStartedAt: null,
    });

    await expect(
      runCommand(
        ["maintenance", "--data-dir", dataDir, "db-backups", "recover"],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(collectLogPayloads(vi.mocked(console.error))[0]).toContain(
      `identity of pid ${String(process.pid)} could not be checked`,
    );
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(true);

    await runCommand(
      [
        "maintenance",
        "--data-dir",
        dataDir,
        "db-backups",
        "recover",
        "--force",
      ],
      register,
    );

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines[0]).toBe(
      `The identity of pid ${String(process.pid)} could not be checked; --force treated it as a restore that is no longer running.`,
    );
    expect(lines[1]).toContain("Recovered the interrupted restore of");
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(false);
    expect(existsSync(join(dataDir, "db-restore-staging-x"))).toBe(false);
  });

  it("refuses a live restore even with --force", async () => {
    const dataDir = await leaveMarker(readOwnDbBackupRestoreOwner());

    await expect(
      runCommand(
        [
          "maintenance",
          "--data-dir",
          dataDir,
          "db-backups",
          "recover",
          "--force",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(collectLogPayloads(vi.mocked(console.error))[0]).toContain(
      "is running",
    );
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(true);
  });

  it("recovers a dead marker without --force and prints JSON on request", async () => {
    const dataDir = await leaveMarker({
      bootedAt: readBootTimeMs() - 86_400_000,
      pid: process.pid,
      pidStartedAt: null,
    });

    await runCommand(
      ["maintenance", "--data-dir", dataDir, "db-backups", "recover", "--json"],
      register,
    );

    const [payload] = collectLogPayloads(vi.mocked(console.log));
    expect(JSON.parse(String(payload))).toMatchObject({
      identity: "dead",
      phase: "staging",
      recovered: true,
    });
    expect(existsSync(formatDbBackupRestoringPath(dataDir))).toBe(false);
  });
});
