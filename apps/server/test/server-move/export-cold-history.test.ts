import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { readColdArchiveReferences } from "@bb/db";
import {
  extractServerArchive,
  installImportedServerFiles,
  serverMovedFileSchema,
  ServerArchiveError,
  type ServerArchiveMissingColdFile,
} from "@bb/server-archive";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  exportServerArchive,
  removeLeftoverServerExportWorkDirs,
} from "../../src/services/server-move/export.js";
import {
  coldPath,
  createSourceFixture,
  moveThread,
  openDataDir,
  readEvents,
  registerColdDataDirCleanup,
  restoreHistory,
  runColdDataDirCleanups,
  seedThread,
  type DataDirFixture,
  type TestService,
} from "../helpers/cold-data-dir.js";

const copyReadFailure = vi.hoisted(() => ({ armed: false }));

vi.mock(
  "../../src/services/threads/cold-storage-format.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../src/services/threads/cold-storage-format.js")
      >();
    return {
      ...actual,
      readColdArchive: (args: Parameters<typeof actual.readColdArchive>[0]) => {
        if (
          copyReadFailure.armed &&
          args.path.includes(`${sep}server-export${sep}`)
        ) {
          return Promise.reject(new Error("the copy was damaged"));
        }
        return actual.readColdArchive(args);
      },
    };
  },
);

const logger = { warn: () => undefined };

afterEach(async () => {
  copyReadFailure.armed = false;
  vi.restoreAllMocks();
  await runColdDataDirCleanups();
});

let exportCounter = 0;

function exportArchive(
  fixture: DataDirFixture,
  exportLogger: { warn: (...args: unknown[]) => void } = logger,
) {
  exportCounter += 1;
  return exportServerArchive({
    appVersion: "1.0.0",
    coldStorage: fixture.service,
    dataDir: fixture.dataDir,
    db: fixture.db,
    fileName: "server.tar.gz",
    logger: exportLogger,
    now: 1_700_000_000_000,
    sourceServerHostId: null,
    workDir: join(fixture.dataDir, "server-export", `export-${exportCounter}`),
  });
}

function afterDatabaseCapture(
  fixture: DataDirFixture,
  hook: () => Promise<void>,
): void {
  const client = fixture.db.$client;
  const capture = client.backup.bind(client);
  vi.spyOn(client, "backup").mockImplementation(async (...args) => {
    const metadata = await capture(...args);
    await hook();
    return metadata;
  });
}

async function importArchive(archivePath: string): Promise<
  DataDirFixture & {
    manifestPaths: string[];
    missingColdFiles: ServerArchiveMissingColdFile[] | undefined;
  }
> {
  const stagingDir = await mkdtemp(join(tmpdir(), "bb-import-stage-"));
  registerColdDataDirCleanup(() =>
    rm(stagingDir, { force: true, recursive: true }),
  );
  const manifest = await extractServerArchive({
    archivePath,
    destinationDir: stagingDir,
  });
  const dataDir = await mkdtemp(join(tmpdir(), "bb-import-target-"));
  await installImportedServerFiles({
    dataDir,
    localServerUrl: null,
    manifest,
    stagingDir,
  });
  const fixture = await openDataDir(dataDir);
  return {
    ...fixture,
    manifestPaths: manifest.entries.map((entry) => entry.path),
    missingColdFiles: manifest.missingColdFiles,
  };
}

describe("server export with cold history", () => {
  it("archives only files its captured database references when a move commits after the capture", async () => {
    const source = await createSourceFixture();
    const coldId = seedThread(source, "cold");
    const lateId = seedThread(source, "late");
    const coldBaseline = readEvents(source.db, coldId);
    const lateBaseline = readEvents(source.db, lateId);
    await moveThread(source.service, coldId);
    const coldFile = coldPath(source.db, coldId);
    let lateFile: string | null = null;
    afterDatabaseCapture(source, async () => {
      await moveThread(source.service, lateId);
      lateFile = coldPath(source.db, lateId);
    });

    const archive = await exportArchive(source);

    expect(lateFile).not.toBeNull();
    const imported = await importArchive(archive.path);
    expect(imported.manifestPaths).toContain(coldFile);
    expect(imported.manifestPaths).not.toContain(lateFile);
    const references = readColdArchiveReferences(imported.db.$client);
    expect(references.map((reference) => reference.relativePath)).toEqual([
      coldFile,
    ]);
    for (const reference of references) {
      expect(existsSync(join(imported.dataDir, reference.relativePath))).toBe(
        true,
      );
    }
    expect(readEvents(imported.db, lateId)).toEqual(lateBaseline);
    await expect(restoreHistory(imported.service, coldId)).resolves.toEqual({
      state: "ready",
    });
    expect(readEvents(imported.db, coldId)).toEqual(coldBaseline);
  });

  it("copies a captured file that a restore obsoletes during the export and releases the lease afterwards", async () => {
    const source = await createSourceFixture();
    const threadId = seedThread(source, "restored");
    const baseline = readEvents(source.db, threadId);
    await moveThread(source.service, threadId);
    const file = coldPath(source.db, threadId);
    const absoluteFile = join(source.dataDir, file);
    let duringExport: ReturnType<TestService["reclaimObsoleteFiles"]> | null =
      null;
    afterDatabaseCapture(source, async () => {
      await expect(restoreHistory(source.service, threadId)).resolves.toEqual({
        state: "ready",
      });
      duringExport = source.service.reclaimObsoleteFiles();
    });

    const archive = await exportArchive(source);

    expect(duringExport).toEqual({
      deleted: 0,
      failed: 0,
      skippedForLease: true,
    });
    const imported = await importArchive(archive.path);
    expect(imported.manifestPaths).toContain(file);
    expect(existsSync(absoluteFile)).toBe(true);
    expect(source.service.reclaimObsoleteFiles()).toEqual({
      deleted: 1,
      failed: 0,
      skippedForLease: false,
    });
    expect(existsSync(absoluteFile)).toBe(false);
    await expect(restoreHistory(imported.service, threadId)).resolves.toEqual({
      state: "ready",
    });
    expect(readEvents(imported.db, threadId)).toEqual(baseline);
  });

  it("fails with the thread and a retry step, and publishes nothing, when a cold file's directory points outside cold-history", async () => {
    const source = await createSourceFixture();
    const threadId = seedThread(source, "escaped");
    await moveThread(source.service, threadId);
    const threadDir = join(source.dataDir, "cold-history", threadId);
    const outside = join(source.dataDir, "outside-cold");
    await rename(threadDir, outside);
    await symlink(outside, threadDir);
    const workDir = join(source.dataDir, "server-export", "escaped");

    const error = await exportServerArchive({
      appVersion: "1.0.0",
      coldStorage: source.service,
      dataDir: source.dataDir,
      db: source.db,
      fileName: "server.tar.gz",
      logger,
      now: 1,
      sourceServerHostId: null,
      workDir,
    }).then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(ServerArchiveError);
    expect(String((error as Error).message)).toContain(threadId);
    expect(String((error as Error).message)).toContain(
      "Free disk space or fix the file permissions, then run the export again",
    );
    expect(String((error as Error).message)).not.toContain("Delete the thread");
    expect(existsSync(join(workDir, "server.tar.gz"))).toBe(false);
    expect(await readdir(workDir)).toEqual([]);
    expect(source.service.reclaimObsoleteFiles().skippedForLease).toBe(false);
  });

  it("fails with the thread and a retry step, and leaves nothing in the work directory, when a cold file cannot be read", async () => {
    const source = await createSourceFixture();
    const threadId = seedThread(source, "unreadable");
    await moveThread(source.service, threadId);
    const filePath = join(
      source.dataDir,
      ...coldPath(source.db, threadId).split("/"),
    );
    await chmod(filePath, 0o000);
    const workDir = join(source.dataDir, "server-export", "unreadable");

    try {
      const error = await exportServerArchive({
        appVersion: "1.0.0",
        coldStorage: source.service,
        dataDir: source.dataDir,
        db: source.db,
        fileName: "server.tar.gz",
        logger,
        now: 1,
        sourceServerHostId: null,
        workDir,
      }).then(
        () => null,
        (reason: unknown) => reason,
      );

      expect(error).toBeInstanceOf(ServerArchiveError);
      expect(String((error as Error).message)).toContain(threadId);
      expect(String((error as Error).message)).toContain(
        "Free disk space or fix the file permissions, then run the export again",
      );
      expect(String((error as Error).message)).not.toContain(
        "Delete the thread",
      );
      expect(await readdir(workDir)).toEqual([]);
      expect(source.service.reclaimObsoleteFiles().skippedForLease).toBe(false);
    } finally {
      await chmod(filePath, 0o600);
    }
  });

  it("round-trips hot and cold threads through export, import and restore", async () => {
    const source = await createSourceFixture();
    const hotId = seedThread(source, "hot");
    const coldIds = [
      seedThread(source, "cold-a"),
      seedThread(source, "cold-b"),
    ];
    const baselines = new Map(
      [hotId, ...coldIds].map((id) => [id, readEvents(source.db, id)]),
    );
    for (const id of coldIds) {
      await moveThread(source.service, id);
    }
    expect(readEvents(source.db, coldIds[0] ?? "")).not.toEqual(
      baselines.get(coldIds[0] ?? ""),
    );

    const archive = await exportArchive(source);

    expect(archive.oldCopyEntries).toContain("cold-history");
    expect(
      serverMovedFileSchema.shape.oldCopyEntries.parse(archive.oldCopyEntries),
    ).toEqual(archive.oldCopyEntries);
    const imported = await importArchive(archive.path);
    expect(
      imported.manifestPaths
        .filter((path) => path.startsWith("cold-history/"))
        .sort(),
    ).toEqual(coldIds.map((id) => coldPath(source.db, id)).sort());
    expect(readEvents(imported.db, hotId)).toEqual(baselines.get(hotId));
    for (const id of coldIds) {
      await expect(restoreHistory(imported.service, id)).resolves.toEqual({
        state: "ready",
      });
      expect(readEvents(imported.db, id)).toEqual(baselines.get(id));
    }
  });

  it("records no gap and no warning when every referenced cold file is intact", async () => {
    const source = await createSourceFixture();
    const coldId = seedThread(source, "cold-intact");
    await moveThread(source.service, coldId);
    const warn = vi.fn();

    const archive = await exportArchive(source, { warn });

    expect(archive.missingColdFiles).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    const imported = await importArchive(archive.path);
    expect(imported.missingColdFiles).toBeUndefined();
  });

  it.each([
    ["missing", "missing", (path: string) => rm(path)],
    [
      "corrupted",
      "digest_mismatch",
      (path: string) => writeFile(path, gzipSync("something else entirely")),
    ],
    [
      "replaced by a directory",
      "not_regular_file",
      async (path: string) => {
        await rm(path);
        await mkdir(path);
      },
    ],
  ])(
    "exports around a cold file that is already %s, records the gap and keeps the other thread",
    async (_label, reason, damage) => {
      const source = await createSourceFixture();
      const lostId = seedThread(source, "cold-lost");
      const keptId = seedThread(source, "cold-kept");
      const keptEvents = readEvents(source.db, keptId);
      await moveThread(source.service, lostId);
      await moveThread(source.service, keptId);
      const lostPath = coldPath(source.db, lostId);
      await damage(join(source.dataDir, ...lostPath.split("/")));
      source.db.$client
        .prepare(
          "UPDATE cold_thread_archives SET state = 'failed' WHERE thread_id = ?",
        )
        .run(lostId);
      const warn = vi.fn();

      const archive = await exportArchive(source, { warn });

      const expectedGap = { path: lostPath, reason, threadId: lostId };
      expect(archive.missingColdFiles).toEqual([expectedGap]);
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]?.[1]);
      expect(message).toContain(lostId);
      expect(message).toContain("Delete the thread, or keep it as it is");
      const imported = await importArchive(archive.path);
      expect(imported.missingColdFiles).toEqual([expectedGap]);
      expect(
        imported.manifestPaths.filter((path) =>
          path.startsWith("cold-history/"),
        ),
      ).toEqual([coldPath(source.db, keptId)]);
      await expect(restoreHistory(imported.service, keptId)).resolves.toEqual({
        state: "ready",
      });
      expect(readEvents(imported.db, keptId)).toEqual(keptEvents);
    },
  );
});

describe("server export when the copy of a cold file fails verification", () => {
  it("fails with a retryable error and records no gap when the file in the data directory is intact", async () => {
    const source = await createSourceFixture();
    const threadId = seedThread(source, "copy-damaged");
    await moveThread(source.service, threadId);
    copyReadFailure.armed = true;

    const error = await exportArchive(source).then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(ServerArchiveError);
    const message = String((error as Error).message);
    expect(message).toContain(threadId);
    expect(message).toContain("damaged while it was copied into the export");
    expect(message).toContain(
      "Free disk space or fix the file permissions, then run the export again",
    );
    expect(message).not.toContain("Delete the thread");
    expect(source.service.reclaimObsoleteFiles().skippedForLease).toBe(false);
  });

  it("records a gap when the file in the data directory also fails verification", async () => {
    const source = await createSourceFixture();
    const threadId = seedThread(source, "both-damaged");
    await moveThread(source.service, threadId);
    const lostPath = coldPath(source.db, threadId);
    await writeFile(
      join(source.dataDir, ...lostPath.split("/")),
      gzipSync("something else entirely"),
    );
    copyReadFailure.armed = true;

    const archive = await exportArchive(source);

    expect(archive.missingColdFiles).toEqual([
      { path: lostPath, reason: "digest_mismatch", threadId },
    ]);
  });
});

describe("leftover server export work directories", () => {
  it("removes every work directory an earlier export left behind and says so", async () => {
    const source = await createSourceFixture();
    const root = join(source.dataDir, "server-export");
    await mkdir(join(root, "killed", "snapshot", "cold-history"), {
      recursive: true,
    });
    await writeFile(
      join(root, "killed", "snapshot", "cold-history", "a.jsonl.gz"),
      "cold bytes",
    );
    await mkdir(join(root, "other"), { recursive: true });
    const warn = vi.fn();

    const removed = await removeLeftoverServerExportWorkDirs({
      dataDir: source.dataDir,
      logger: { warn },
    });

    expect(removed.sort()).toEqual(["killed", "other"]);
    expect(existsSync(root)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does nothing and stays silent when there is no work directory", async () => {
    const source = await createSourceFixture();
    const warn = vi.fn();

    await expect(
      removeLeftoverServerExportWorkDirs({
        dataDir: source.dataDir,
        logger: { warn },
      }),
    ).resolves.toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
