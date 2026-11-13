import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  EMPTY_LETTLAND_SEED_STATE,
  formatLettlandSeedStatePath,
  lettlandSeedSource,
  parseLettlandSeedList,
  readLettlandSeedState,
  writeLettlandSeedState,
} from "../src/lettland-seed.fork.js";

const tempDirs: string[] = [];
const SHA = "b8b5f1810d543804eabbce2dbb69a26c3f590fa1";

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vbb-lettland-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { force: true, recursive: true });
  }
});

describe("lettland seed list", () => {
  it("parses the shipped list", async () => {
    const path = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "..",
      "plugins",
      "lettland-seed.fork.json",
    );
    const list = parseLettlandSeedList(await readFile(path, "utf8"));
    expect(list.ref).toBe("master");
    expect(list.plugins).toContain("tasks-fork");
    expect(new Set(list.plugins).size).toBe(list.plugins.length);
  });

  it("rejects fixed commits, other branches, duplicates, and unknown keys", () => {
    const base = { plugins: ["a"], schemaVersion: 1, ref: "master" };
    expect(() => parseLettlandSeedList(JSON.stringify(base))).not.toThrow();
    expect(() =>
      parseLettlandSeedList(JSON.stringify({ ...base, ref: SHA })),
    ).toThrow();
    expect(() =>
      parseLettlandSeedList(JSON.stringify({ ...base, ref: "main" })),
    ).toThrow();
    expect(() =>
      parseLettlandSeedList(JSON.stringify({ ...base, plugins: ["a", "a"] })),
    ).toThrow();
    expect(() =>
      parseLettlandSeedList(JSON.stringify({ ...base, extra: true })),
    ).toThrow();
  });

  it("tracks the master branch", () => {
    expect(lettlandSeedSource("master")).toBe(
      "git:https://github.com/lettland/bb-plugins.git@master",
    );
  });
});

describe("lettland seed state file", () => {
  it("reads legacy installed records without a bumping field", async () => {
    const dataDir = await tempDir();
    const path = formatLettlandSeedStatePath(dataDir);
    await mkdir(dirname(path), { recursive: true });
    const installed = { alpha: { at: "2026-01-01T00:00:00.000Z", sha: SHA } };
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 1,
        installed,
        failed: {},
        transientFailures: {},
      }),
    );
    expect(await readLettlandSeedState(dataDir)).toMatchObject({
      installed,
      bumping: {},
    });
  });
  it("reads an empty state when the file is missing", async () => {
    expect(await readLettlandSeedState(await tempDir())).toEqual(
      EMPTY_LETTLAND_SEED_STATE,
    );
  });

  it("writes atomically and reads back", async () => {
    const dataDir = await tempDir();
    const state = {
      ...EMPTY_LETTLAND_SEED_STATE,
      installed: { "tasks-fork": { at: "2026-01-01T00:00:00.000Z", sha: SHA } },
      transientFailures: {
        devkit: { count: 2, firstAt: "2026-01-01T00:00:00.000Z" },
      },
    };
    await writeLettlandSeedState(dataDir, state);
    expect(await readLettlandSeedState(dataDir)).toEqual(state);
    const names = await readdir(dirname(formatLettlandSeedStatePath(dataDir)));
    expect(names).toEqual(["lettland-seed.json"]);
  });

  it("fails loudly on a malformed file and leaves it unchanged", async () => {
    const dataDir = await tempDir();
    const path = formatLettlandSeedStatePath(dataDir);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "{not json");
    await expect(readLettlandSeedState(dataDir)).rejects.toThrow(path);
    expect(await readFile(path, "utf8")).toBe("{not json");
    await writeFile(path, JSON.stringify({ schemaVersion: 1, installed: 5 }));
    await expect(readLettlandSeedState(dataDir)).rejects.toThrow(path);
  });
});
