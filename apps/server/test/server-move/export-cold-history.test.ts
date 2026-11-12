import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  coldThreadArchives,
  createConnection,
  createProject,
  events,
  noopNotifier,
  readColdArchiveReferences,
  upsertHost,
  type DbConnection,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import {
  extractServerArchive,
  installImportedServerFiles,
  serverMovedFileSchema,
  ServerArchiveError,
} from "@bb/server-archive";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exportServerArchive } from "../../src/services/server-move/export.js";
import { createColdStorageService } from "../../src/services/threads/cold-storage.js";
import { createArchivedThread } from "../helpers/archived-thread.js";

type TestService = ReturnType<typeof createColdStorageService>;

interface DataDirFixture {
  dataDir: string;
  db: DbConnection;
  service: TestService;
}

const logger = { warn: () => undefined };
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

async function openDataDir(dataDir: string): Promise<DataDirFixture> {
  const databasePath = join(dataDir, "bb.db");
  const db = createConnection(databasePath);
  const service = createColdStorageService({
    dataDir,
    databasePath,
    db,
    logger,
    notifyHistoryRewritten: () => {},
  });
  cleanups.push(async () => {
    await service.dispose();
    db.$client.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  return { dataDir, db, service };
}

async function createSourceFixture(): Promise<
  DataDirFixture & { projectId: string }
> {
  const dataDir = await mkdtemp(join(tmpdir(), "bb-export-cold-"));
  const template = createMigratedConnection();
  try {
    await writeFile(join(dataDir, "bb.db"), template.$client.serialize());
  } finally {
    template.$client.close();
  }
  const fixture = await openDataDir(dataDir);
  const host = upsertHost(fixture.db, noopNotifier, { name: "export host" });
  const { project } = createProject(fixture.db, noopNotifier, {
    name: "export cold",
    source: { hostId: host.id, path: "/tmp/export-cold", type: "local_path" },
  });
  return { ...fixture, projectId: project.id };
}

function seedThread(
  fixture: DataDirFixture & { projectId: string },
  tag: string,
): string {
  const thread = createArchivedThread(fixture.db, noopNotifier, {
    projectId: fixture.projectId,
    providerId: "provider",
  });
  fixture.db
    .insert(events)
    .values([
      {
        createdAt: 1,
        data: JSON.stringify({ providerThreadId: `${tag}-provider` }),
        environmentId: null,
        id: `${tag}-identity`,
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        providerThreadId: `${tag}-provider`,
        scopeKind: "thread" as const,
        sequence: 1,
        threadId: thread.id,
        turnId: null,
        type: "thread/identity" as const,
      },
      ...[2, 3, 4].map((sequence) => ({
        createdAt: sequence,
        data: JSON.stringify({ message: `${tag} history ${sequence}` }),
        environmentId: null,
        id: `${tag}-history-${sequence}`,
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        providerThreadId: null,
        scopeKind: "thread" as const,
        sequence,
        threadId: thread.id,
        turnId: null,
        type: "system/error" as const,
      })),
    ])
    .run();
  return thread.id;
}

function readEvents(db: DbConnection, threadId: string) {
  return db
    .select()
    .from(events)
    .where(eq(events.threadId, threadId))
    .orderBy(events.sequence)
    .all();
}

async function moveThread(service: TestService, threadId: string) {
  const outcome = await service.archiveThread(threadId);
  if (outcome.status !== "moved") {
    throw new Error(`Expected a completed cold move, got ${outcome.status}.`);
  }
}

function coldPath(db: DbConnection, threadId: string): string {
  const row = db
    .select({ relativePath: coldThreadArchives.relativePath })
    .from(coldThreadArchives)
    .where(eq(coldThreadArchives.threadId, threadId))
    .get();
  if (row?.relativePath === undefined || row.relativePath === null) {
    throw new Error("Expected the thread to reference a cold file.");
  }
  return row.relativePath;
}

async function restoreHistory(service: TestService, threadId: string) {
  const state = service.request(threadId);
  return state.state === "restoring"
    ? service.waitForHistory(threadId)
    : state;
}

let exportCounter = 0;

function exportArchive(fixture: DataDirFixture) {
  exportCounter += 1;
  return exportServerArchive({
    appVersion: "1.0.0",
    coldStorage: fixture.service,
    dataDir: fixture.dataDir,
    db: fixture.db,
    fileName: "server.tar.gz",
    logger,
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

async function importArchive(
  archivePath: string,
): Promise<DataDirFixture & { manifestPaths: string[] }> {
  const stagingDir = await mkdtemp(join(tmpdir(), "bb-import-stage-"));
  cleanups.push(() => rm(stagingDir, { force: true, recursive: true }));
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

  it.each([
    [
      "missing",
      async (path: string) => {
        await rm(path);
      },
    ],
    [
      "corrupted",
      async (path: string) => {
        await writeFile(path, gzipSync("not the recorded history"));
      },
    ],
    [
      "truncated",
      async (path: string) => {
        const bytes = await readFile(path);
        await writeFile(path, bytes.subarray(0, Math.floor(bytes.length / 2)));
      },
    ],
  ])(
    "fails and publishes nothing when a referenced file is %s",
    async (_label, damage) => {
      const source = await createSourceFixture();
      const threadId = seedThread(source, "damaged");
      await moveThread(source.service, threadId);
      await damage(join(source.dataDir, coldPath(source.db, threadId)));
      const workDir = join(source.dataDir, "server-export", "damaged");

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
      expect(existsSync(join(workDir, "server.tar.gz"))).toBe(false);
      expect(await readdir(workDir)).toEqual([]);
      expect(source.service.reclaimObsoleteFiles().skippedForLease).toBe(false);
    },
  );

  it("round-trips hot and cold threads through export, import and restore", async () => {
    const source = await createSourceFixture();
    const hotId = seedThread(source, "hot");
    const coldIds = [seedThread(source, "cold-a"), seedThread(source, "cold-b")];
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
    expect(imported.manifestPaths.filter((path) => path.startsWith("cold-history/")).sort()).toEqual(
      coldIds.map((id) => coldPath(source.db, id)).sort(),
    );
    expect(readEvents(imported.db, hotId)).toEqual(baselines.get(hotId));
    for (const id of coldIds) {
      await expect(restoreHistory(imported.service, id)).resolves.toEqual({
        state: "ready",
      });
      expect(readEvents(imported.db, id)).toEqual(baselines.get(id));
    }
  });
});
