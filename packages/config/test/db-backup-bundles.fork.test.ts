import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearDbBackupRestoring,
  formatDbBackupsDir,
  formatUtcStamp,
  listDbBackupNamesInUse,
  listDbBackups,
  pruneDbBackups,
  writeDbBackupInProgress,
  writeDbBackupRestoring,
} from "../src/db-backups.fork.js";
import {
  isDbBackupBundleFilePath,
  parseDbBackupBundleManifest,
} from "../src/db-backup-bundle.fork.js";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vbb-bundles-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { force: true, recursive: true });
  }
});

const stamp = (date: string): string => formatUtcStamp(new Date(date));
const PINNED_BUNDLE = `bb-pre-vbb-${stamp("2026-01-01T00:00:00Z")}.bundle`;
const ROLLING_LEGACY = `bb-${stamp("2026-02-01T00:00:00Z")}-0154_thread_purges.db`;
const ROLLING_BUNDLE = `bb-${stamp("2026-03-01T00:00:00Z")}-0163_cold.bundle`;
const NEWER_BUNDLE = `bb-${stamp("2026-04-01T00:00:00Z")}-0164_next.bundle`;

async function writeBundle(
  directory: string,
  name: string,
  coldBytes: number,
): Promise<void> {
  await mkdir(join(directory, name, "cold-history", "thr_1"), {
    recursive: true,
  });
  await writeFile(join(directory, name, "bb.db"), "database");
  await writeFile(join(directory, name, "manifest.json"), "{}");
  await writeFile(
    join(directory, name, "cold-history", "thr_1", "a.jsonl.gz"),
    Buffer.alloc(coldBytes),
  );
}

async function seedMixed(dataDir: string): Promise<string> {
  const directory = formatDbBackupsDir(dataDir);
  await mkdir(directory, { recursive: true });
  await writeBundle(directory, PINNED_BUNDLE, 100);
  await writeFile(join(directory, ROLLING_LEGACY), "legacy-rolling");
  await writeBundle(directory, ROLLING_BUNDLE, 300);
  await mkdir(join(directory, `${NEWER_BUNDLE}.partial`), { recursive: true });
  await mkdir(join(directory, "bb-x.bundle.partial"), { recursive: true });
  await writeFile(join(directory, "bb-20260101T000000Z-x.bundle"), "a file");
  return directory;
}

describe("listing and pruning with bundles", () => {
  it("lists legacy files and bundles together with total size and format", async () => {
    const dataDir = await tempDir();
    await seedMixed(dataDir);

    const entries = listDbBackups(dataDir);

    expect(
      entries.map((entry) => [
        entry.name,
        entry.kind,
        entry.format,
        entry.sizeBytes,
      ]),
    ).toEqual([
      [PINNED_BUNDLE, "pinned", "bundle", 100 + "database".length + 2],
      [ROLLING_LEGACY, "rolling", "legacy", "legacy-rolling".length],
      [ROLLING_BUNDLE, "rolling", "bundle", 300 + "database".length + 2],
    ]);
  });

  it("prunes rolling bundles and legacy files and keeps the pinned bundle unless asked", async () => {
    const dataDir = await tempDir();
    const directory = await seedMixed(dataDir);

    const removed = pruneDbBackups(dataDir, { includePinned: false });

    expect(removed.map((entry) => entry.name)).toEqual([
      ROLLING_LEGACY,
      ROLLING_BUNDLE,
    ]);
    expect(existsSync(join(directory, ROLLING_BUNDLE))).toBe(false);
    expect(existsSync(join(directory, PINNED_BUNDLE))).toBe(true);
    expect(existsSync(join(directory, "bb-x.bundle.partial"))).toBe(true);

    pruneDbBackups(dataDir, { includePinned: true });
    expect(listDbBackups(dataDir)).toEqual([]);
    expect(existsSync(join(directory, PINNED_BUNDLE))).toBe(false);
  });

  it("never prunes the bundle a migration or a live restore still needs", async () => {
    const dataDir = await tempDir();
    const directory = await seedMixed(dataDir);
    await writeBundle(directory, NEWER_BUNDLE, 5);
    writeDbBackupInProgress(directory, ROLLING_BUNDLE);
    writeDbBackupRestoring(dataDir, NEWER_BUNDLE);

    expect([...listDbBackupNamesInUse(dataDir)].sort()).toEqual(
      [ROLLING_BUNDLE, NEWER_BUNDLE].sort(),
    );
    const removed = pruneDbBackups(dataDir, { includePinned: true });

    expect(removed.map((entry) => entry.name).sort()).toEqual(
      [PINNED_BUNDLE, ROLLING_LEGACY].sort(),
    );
    expect(existsSync(join(directory, ROLLING_BUNDLE))).toBe(true);
    expect(existsSync(join(directory, NEWER_BUNDLE))).toBe(true);

    clearDbBackupRestoring(dataDir);
    expect(
      pruneDbBackups(dataDir, { includePinned: true }).map(
        (entry) => entry.name,
      ),
    ).toEqual([NEWER_BUNDLE]);
  });

  it("does not protect a bundle named by a restore marker whose process has exited", async () => {
    const dataDir = await tempDir();
    const directory = await seedMixed(dataDir);
    const finished = spawnSync(process.execPath, ["-e", ""]);
    await writeFile(
      join(directory, "restoring.json"),
      `${JSON.stringify({ name: ROLLING_BUNDLE, pid: finished.pid })}\n`,
    );

    expect([...listDbBackupNamesInUse(dataDir)]).toEqual([]);
    expect(
      pruneDbBackups(dataDir, { includePinned: false }).map(
        (entry) => entry.name,
      ),
    ).toContain(ROLLING_BUNDLE);
  });
});

describe("bundle manifest", () => {
  const sha = "a".repeat(64);
  const valid = {
    createdAt: "2026-01-01T00:00:00.000Z",
    files: [
      { path: "bb.db", sha256: sha, size: 1 },
      { path: "cold-history/thr_1/a.jsonl.gz", sha256: sha, size: 2 },
    ],
    format: "bb-db-backup-bundle",
    migrationTag: "0163_cold",
    version: 1,
  };

  it("accepts a bundle with the database and cold files", () => {
    expect(parseDbBackupBundleManifest(valid).files).toHaveLength(2);
  });

  it.each([
    ["a missing database", { ...valid, files: valid.files.slice(1) }],
    ["a duplicate path", { ...valid, files: [...valid.files, valid.files[0]] }],
    ["an unknown version", { ...valid, version: 2 }],
    [
      "a path outside cold-history",
      { ...valid, files: [...valid.files, { ...valid.files[0], path: "x/y" }] },
    ],
    [
      "a traversing path",
      {
        ...valid,
        files: [
          ...valid.files,
          { ...valid.files[0], path: "cold-history/../a" },
        ],
      },
    ],
    ["an extra key", { ...valid, extra: true }],
  ])("rejects %s", (_label, manifest) => {
    expect(() => parseDbBackupBundleManifest(manifest)).toThrow(
      /manifest is invalid/u,
    );
  });

  it.each([
    ["bb.db", true],
    ["cold-history/thr_1/a.jsonl.gz", true],
    ["cold-history/a.jsonl.gz", false],
    ["cold-history/thr_1/sub/a.jsonl.gz", false],
    ["cold-history//a", false],
    ["manifest.json", false],
  ])("classifies %s as a bundle file path: %s", (path, expected) => {
    expect(isDbBackupBundleFilePath(path)).toBe(expected);
  });
});
