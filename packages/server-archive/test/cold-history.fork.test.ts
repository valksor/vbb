import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { makeTempDir } from "@bb/test-helpers";
import { describe, expect, it } from "vitest";
import {
  extractServerArchive,
  installImportedServerFiles,
  listServerOwnedEntries,
  ServerArchiveError,
  serverMovedFileSchema,
  writeServerArchive,
} from "../src/index.js";

const COLD_PATH = "cold-history/thr_cold/abc-123.jsonl.gz";

async function writeDataFile(
  dataDir: string,
  relativePath: string,
  body: string,
): Promise<void> {
  const filePath = path.join(dataDir, ...relativePath.split("/"));
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, body, { mode: 0o600 });
}

const MANIFEST = {
  createdAt: 1,
  bbVersion: "0.43.1",
  protocolVersion: 209,
  migrationCount: 142,
  sourceDataDir: "/home/old/.bb",
  sourceServerHostId: "host-old",
  serverMoveExperiment: true,
};

describe("cold history in server archives", () => {
  it("leaves cold-history out of the generic inventory", async () => {
    const dataDir = await makeTempDir();
    await writeDataFile(dataDir, "bb.db", "database");
    await writeDataFile(dataDir, COLD_PATH, "cold bytes");

    const inventory = await listServerOwnedEntries(dataDir);

    expect(inventory.entries.map((entry) => entry.path)).toEqual(["bb.db"]);
    expect(inventory.skippedPaths).toEqual([]);
  });

  it("writes, extracts and installs explicit cold files with private directories", async () => {
    const sourceDataDir = await makeTempDir();
    await writeDataFile(sourceDataDir, "bb.db", "database");
    await writeDataFile(sourceDataDir, COLD_PATH, "cold bytes");
    const workDir = await makeTempDir();
    const archivePath = path.join(workDir, "server.tar.gz");
    await writeServerArchive({
      outPath: archivePath,
      files: [
        { archivePath: "bb.db", sourcePath: path.join(sourceDataDir, "bb.db") },
        {
          archivePath: COLD_PATH,
          sourcePath: path.join(sourceDataDir, ...COLD_PATH.split("/")),
        },
      ],
      manifest: MANIFEST,
    });
    const stagingDir = path.join(workDir, "staging");
    const manifest = await extractServerArchive({
      archivePath,
      destinationDir: stagingDir,
    });
    expect(manifest.entries.map((entry) => entry.path)).toEqual([
      "bb.db",
      COLD_PATH,
    ]);
    const targetDir = await makeTempDir();

    const result = await installImportedServerFiles({
      stagingDir,
      dataDir: targetDir,
      manifest,
      localServerUrl: null,
    });

    expect(result.importedEntries).toContain(COLD_PATH);
    expect(
      await readFile(path.join(targetDir, ...COLD_PATH.split("/")), "utf8"),
    ).toBe("cold bytes");
    for (const directory of ["cold-history", "cold-history/thr_cold"]) {
      const stats = await stat(path.join(targetDir, ...directory.split("/")));
      expect(stats.mode & 0o777).toBe(0o700);
    }
  });

  it("refuses a target whose cold-history directory holds files, and accepts an empty one", async () => {
    const sourceDataDir = await makeTempDir();
    await writeDataFile(sourceDataDir, "bb.db", "database");
    await writeDataFile(sourceDataDir, COLD_PATH, "cold bytes");
    const workDir = await makeTempDir();
    const archivePath = path.join(workDir, "server.tar.gz");
    await writeServerArchive({
      outPath: archivePath,
      files: [
        { archivePath: "bb.db", sourcePath: path.join(sourceDataDir, "bb.db") },
        {
          archivePath: COLD_PATH,
          sourcePath: path.join(sourceDataDir, ...COLD_PATH.split("/")),
        },
      ],
      manifest: MANIFEST,
    });
    const stagingDir = path.join(workDir, "staging");
    const manifest = await extractServerArchive({
      archivePath,
      destinationDir: stagingDir,
    });
    const reusedDir = await makeTempDir();
    await writeDataFile(reusedDir, "cold-history/thr_old/old.jsonl.gz", "old");

    const error = await installImportedServerFiles({
      stagingDir,
      dataDir: reusedDir,
      manifest,
      localServerUrl: null,
    }).then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(ServerArchiveError);
    expect(error instanceof ServerArchiveError ? error.code : null).toBe(
      "server_data_exists",
    );
    expect(String((error as Error).message)).toContain("cold-history");
    expect(
      await readFile(
        path.join(reusedDir, "cold-history", "thr_old", "old.jsonl.gz"),
        "utf8",
      ),
    ).toBe("old");
    await expect(stat(path.join(reusedDir, "bb.db"))).rejects.toThrow();

    const emptyColdDir = await makeTempDir();
    await mkdir(path.join(emptyColdDir, "cold-history"));
    await installImportedServerFiles({
      stagingDir,
      dataDir: emptyColdDir,
      manifest,
      localServerUrl: null,
    });
    expect(
      await readFile(path.join(emptyColdDir, ...COLD_PATH.split("/")), "utf8"),
    ).toBe("cold bytes");
  });

  it.each([
    "cold-history/../auth-secret",
    "cold-historyx/thr/file.jsonl.gz",
    "/cold-history/thr/file.jsonl.gz",
  ])("refuses to archive %s", async (archivePath) => {
    const dataDir = await makeTempDir();
    await writeDataFile(dataDir, "payload", "x");
    const error = await writeServerArchive({
      outPath: path.join(await makeTempDir(), "server.tar.gz"),
      files: [{ archivePath, sourcePath: path.join(dataDir, "payload") }],
      manifest: MANIFEST,
    }).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ServerArchiveError);
    expect(error instanceof ServerArchiveError ? error.code : null).toBe(
      "unsafe_entry",
    );
  });

  it("accepts the cold-history directory as an old-copy entry", () => {
    expect(
      serverMovedFileSchema.shape.oldCopyEntries.parse([
        "attachments",
        "cold-history",
      ]),
    ).toEqual(["attachments", "cold-history"]);
  });
});
