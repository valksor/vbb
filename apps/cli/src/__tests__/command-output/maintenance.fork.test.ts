import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatDbBackupsDir, formatUtcStamp } from "@bb/config/db-backups";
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
    await writeFile(join(bundle, "cold-history", "thr_1", "a.jsonl.gz"), "1234567");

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
