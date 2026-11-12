import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { threadScope } from "@bb/domain";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  coldArchiveObsoleteFiles,
  coldThreadArchives,
  createConnection,
  createProject,
  deleteExpiredRetainedEventOutputs,
  events,
  getThread,
  markThreadDeleted,
  noopNotifier,
  retainedEventOutputs,
  upsertHost,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import {
  beginProjectDeletion,
  advanceProjectDeletion,
} from "../../../src/services/projects/project-deletion.js";
import { runThreadLifecycleSweep } from "../../../src/services/system/periodic-sweeps.js";
import {
  createColdStorageService,
  requireThreadHistoryReady,
  type ColdMoveStage,
} from "../../../src/services/threads/cold-storage.js";
import {
  seedEvent,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../../helpers/seed.js";
import { createTestAppHarness } from "../../helpers/test-app.js";
import { runThreadPurges } from "../../helpers/thread-purges.js";
import { requireArchiveRelativePath } from "../../helpers/cold-archive-path.js";
import { createArchivedThread } from "../../helpers/archived-thread.js";
import { markThreadArchived } from "../../helpers/archived-thread.js";

type TestConnection = ReturnType<typeof createConnection>;
type TestService = ReturnType<typeof createColdStorageService>;

const clock = { value: 10 };
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

async function createMigratedFileConnection(dataDir: string) {
  const databasePath = join(dataDir, "bb.db");
  const template = createMigratedConnection();
  try {
    await writeFile(databasePath, template.$client.serialize());
  } finally {
    template.$client.close();
  }
  return createConnection(databasePath);
}

const warnings: { data: object; message: string }[] = [];

function createService(
  dataDir: string,
  db: TestConnection,
  onMoveStage?: (stage: ColdMoveStage, threadId: string) => void | Promise<void>,
): TestService {
  return createColdStorageService({
    dataDir,
    databasePath: join(dataDir, "bb.db"),
    db,
    logger: { warn: (data, message) => warnings.push({ data, message }) },
    notifyHistoryRewritten: () => {},
    now: () => clock.value,
    ...(onMoveStage === undefined ? {} : { onMoveStage }),
  });
}

function seedThreadWithHistory(
  db: TestConnection,
  projectId: string,
  tag: string,
) {
  const thread = createArchivedThread(db, noopNotifier, {
    projectId,
    providerId: "provider",
  });
  db.insert(events)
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
  return thread;
}

async function createFixture(
  options: {
    onMoveStage?: (stage: ColdMoveStage, threadId: string) => void | Promise<void>;
  } = {},
) {
  clock.value = 10;
  warnings.length = 0;
  const dataDir = await mkdtemp(join(tmpdir(), "bb-cold-lifecycle-"));
  const db = await createMigratedFileConnection(dataDir);
  const host = upsertHost(db, noopNotifier, { name: "lifecycle host" });
  const { project } = createProject(db, noopNotifier, {
    name: "lifecycle storage",
    source: {
      hostId: host.id,
      path: "/tmp/lifecycle-storage",
      type: "local_path",
    },
  });
  const thread = seedThreadWithHistory(db, project.id, "life");
  const service = createService(dataDir, db, options.onMoveStage);
  const threadDirectory = join(dataDir, "cold-history", thread.id);
  const readArchive = () =>
    db
      .select()
      .from(coldThreadArchives)
      .where(eq(coldThreadArchives.threadId, thread.id))
      .get();
  return {
    dataDir,
    db,
    dispose: async () => {
      await service.dispose();
      db.$client.close();
      await rm(dataDir, { force: true, recursive: true });
    },
    files: () => readdir(threadDirectory).catch(() => [] as string[]),
    hotRows: () =>
      db
        .select()
        .from(events)
        .where(eq(events.threadId, thread.id))
        .orderBy(events.sequence)
        .all(),
    project,
    readArchive,
    registry: () =>
      db
        .select()
        .from(coldArchiveObsoleteFiles)
        .orderBy(coldArchiveObsoleteFiles.relativePath)
        .all(),
    requirePath: () => {
      const archive = readArchive();
      if (archive === undefined) throw new Error("Expected archive metadata.");
      return requireArchiveRelativePath(archive);
    },
    service,
    thread,
    threadDirectory,
  };
}

async function restoreHistory(service: TestService, threadId: string) {
  const state = service.request(threadId);
  return state.state === "restoring"
    ? service.waitForHistory(threadId)
    : state;
}

async function moveThread(service: TestService, threadId: string) {
  const outcome = await service.archiveThread(threadId);
  if (outcome.status !== "moved") {
    throw new Error(`Expected a completed cold move, got ${outcome.status}.`);
  }
  return outcome;
}

describe("cold archive file lifecycle", () => {
  it("registers the file at restore, removes it in the sweep, and keeps one file across repeated cycles", async () => {
    const fixture = await createFixture();
    try {
      const baseline = fixture.hotRows();
      const generations = new Set<string>();
      for (let cycle = 0; cycle < 3; cycle += 1) {
        await moveThread(fixture.service, fixture.thread.id);
        const path = fixture.requirePath();
        generations.add(path);
        expect(existsSync(join(fixture.dataDir, path))).toBe(true);
        expect(fixture.registry()).toEqual([]);

        const release = fixture.service.acquireColdFileLease();
        await expect(
          restoreHistory(fixture.service, fixture.thread.id),
        ).resolves.toEqual({ state: "ready" });
        expect(fixture.readArchive()).toMatchObject({
          relativePath: null,
          state: "hot",
        });
        expect(fixture.registry()).toEqual([
          expect.objectContaining({
            deleteAttempts: 0,
            lastError: null,
            relativePath: path,
            threadId: fixture.thread.id,
          }),
        ]);
        expect(existsSync(join(fixture.dataDir, path))).toBe(true);

        release();
        expect(fixture.service.reclaimObsoleteFiles()).toEqual({
          deleted: 1,
          failed: 0,
          skippedForLease: false,
        });
        expect(fixture.registry()).toEqual([]);
        expect(existsSync(join(fixture.dataDir, path))).toBe(false);
      }
      expect(generations.size).toBe(3);

      await moveThread(fixture.service, fixture.thread.id);
      expect(await fixture.files()).toHaveLength(1);
      await expect(
        restoreHistory(fixture.service, fixture.thread.id),
      ).resolves.toEqual({ state: "ready" });
      expect(fixture.hotRows()).toEqual(baseline);
      expect(await fixture.files()).toEqual([]);
      expect(fixture.registry()).toEqual([]);
    } finally {
      await fixture.dispose();
    }
  }, 90_000);

  it("keeps the file, the path, and an empty registry when a restore fails", async () => {
    const fixture = await createFixture();
    try {
      await moveThread(fixture.service, fixture.thread.id);
      const path = fixture.requirePath();
      const absolutePath = join(fixture.dataDir, path);
      const bytes = await readFile(absolutePath);
      await writeFile(absolutePath, bytes.subarray(0, -1));

      await expect(
        restoreHistory(fixture.service, fixture.thread.id),
      ).resolves.toMatchObject({ state: "failed" });
      expect(fixture.readArchive()).toMatchObject({
        relativePath: path,
        state: "failed",
      });
      expect(fixture.registry()).toEqual([]);
      expect(fixture.service.reclaimObsoleteFiles().deleted).toBe(0);
      expect(existsSync(absolutePath)).toBe(true);

      await writeFile(absolutePath, bytes);
      expect(
        fixture.service.request(fixture.thread.id, { retry: true }).state,
      ).toBe("restoring");
      await expect(
        fixture.service.waitForHistory(fixture.thread.id),
      ).resolves.toEqual({ state: "ready" });
      expect(fixture.registry()).toEqual([]);
      expect(existsSync(absolutePath)).toBe(false);
    } finally {
      await fixture.dispose();
    }
  }, 60_000);

  describe("crash boundaries", () => {
    it("deletes the file of a committed restore in the startup sweep of a restarted server", async () => {
      const fixture = await createFixture();
      try {
        await moveThread(fixture.service, fixture.thread.id);
        const path = fixture.requirePath();
        fixture.service.acquireColdFileLease();
        await expect(
          restoreHistory(fixture.service, fixture.thread.id),
        ).resolves.toEqual({ state: "ready" });
        expect(existsSync(join(fixture.dataDir, path))).toBe(true);

        const restarted = createService(fixture.dataDir, fixture.db);
        await restarted.recoverInterruptedRestores();
        await restarted.recoverInterruptedMoves();
        expect(existsSync(join(fixture.dataDir, path))).toBe(true);
        expect(restarted.reclaimObsoleteFiles()).toEqual({
          deleted: 1,
          failed: 0,
          skippedForLease: false,
        });
        expect(existsSync(join(fixture.dataDir, path))).toBe(false);
        expect(fixture.registry()).toEqual([]);
        await restarted.dispose();
      } finally {
        await fixture.dispose();
      }
    }, 60_000);

    it("treats a registered file that is already gone as deleted", async () => {
      const fixture = await createFixture();
      try {
        const path = `cold-history/${fixture.thread.id}/already-gone.jsonl.gz`;
        fixture.db
          .insert(coldArchiveObsoleteFiles)
          .values({
            nextAttemptAt: 0,
            obsoletedAt: 1,
            relativePath: path,
            threadId: fixture.thread.id,
          })
          .run();

        expect(fixture.service.reclaimObsoleteFiles()).toEqual({
          deleted: 1,
          failed: 0,
          skippedForLease: false,
        });
        expect(fixture.registry()).toEqual([]);
      } finally {
        await fixture.dispose();
      }
    });

    it.skipIf(isRoot)(
      "records a failed deletion with a growing backoff and deletes the file in a later due pass",
      async () => {
        const fixture = await createFixture();
        try {
          await moveThread(fixture.service, fixture.thread.id);
          const path = fixture.requirePath();
          const release = fixture.service.acquireColdFileLease();
          await restoreHistory(fixture.service, fixture.thread.id);
          release();

          await chmod(fixture.threadDirectory, 0o500);
          try {
            expect(fixture.service.reclaimObsoleteFiles()).toEqual({
              deleted: 0,
              failed: 1,
              skippedForLease: false,
            });
            expect(fixture.registry()).toEqual([
              expect.objectContaining({
                deleteAttempts: 1,
                lastError: expect.any(String),
                nextAttemptAt: 10 + 60_000,
                relativePath: path,
              }),
            ]);
            expect(existsSync(join(fixture.dataDir, path))).toBe(true);

            expect(fixture.service.reclaimObsoleteFiles()).toEqual({
              deleted: 0,
              failed: 0,
              skippedForLease: false,
            });
            expect(fixture.registry()[0]?.deleteAttempts).toBe(1);

            clock.value = 10 + 60_000;
            expect(fixture.service.reclaimObsoleteFiles().failed).toBe(1);
            expect(fixture.registry()[0]).toMatchObject({
              deleteAttempts: 2,
              nextAttemptAt: 10 + 60_000 + 120_000,
            });

            fixture.db
              .update(coldArchiveObsoleteFiles)
              .set({ deleteAttempts: 40 })
              .run();
            clock.value = 10 + 60_000 + 120_000;
            expect(fixture.service.reclaimObsoleteFiles().failed).toBe(1);
            expect(fixture.registry()[0]).toMatchObject({
              deleteAttempts: 41,
              nextAttemptAt: clock.value + 60 * 60_000,
            });
          } finally {
            await chmod(fixture.threadDirectory, 0o700);
          }

          expect(fixture.service.reclaimObsoleteFiles().deleted).toBe(0);
          clock.value += 60 * 60_000;
          expect(fixture.service.reclaimObsoleteFiles()).toEqual({
            deleted: 1,
            failed: 0,
            skippedForLease: false,
          });
          expect(existsSync(join(fixture.dataDir, path))).toBe(false);
          expect(fixture.registry()).toEqual([]);
        } finally {
          await fixture.dispose();
        }
      },
      60_000,
    );
  });

  it("deletes nothing while any lease is held and survives double release", async () => {
    const fixture = await createFixture();
    try {
      await moveThread(fixture.service, fixture.thread.id);
      const path = fixture.requirePath();
      const first = fixture.service.acquireColdFileLease();
      const second = fixture.service.acquireColdFileLease();
      await restoreHistory(fixture.service, fixture.thread.id);

      expect(fixture.service.reclaimObsoleteFiles()).toEqual({
        deleted: 0,
        failed: 0,
        skippedForLease: true,
      });
      first();
      first();
      expect(fixture.service.reclaimObsoleteFiles().skippedForLease).toBe(true);
      expect(existsSync(join(fixture.dataDir, path))).toBe(true);
      expect(fixture.registry()).toHaveLength(1);

      second();
      second();
      expect(fixture.service.reclaimObsoleteFiles()).toEqual({
        deleted: 1,
        failed: 0,
        skippedForLease: false,
      });
      expect(existsSync(join(fixture.dataDir, path))).toBe(false);
    } finally {
      await fixture.dispose();
    }
  }, 60_000);

  it("warns with the lease count on every pass it skips because a lease is held", async () => {
    const fixture = await createFixture();
    try {
      await moveThread(fixture.service, fixture.thread.id);
      const release = fixture.service.acquireColdFileLease();
      const second = fixture.service.acquireColdFileLease();
      warnings.length = 0;
      fixture.service.reclaimObsoleteFiles();
      fixture.service.reclaimObsoleteFiles();
      expect(warnings.map((entry) => entry.data)).toEqual([
        { leases: 2 },
        { leases: 2 },
      ]);
      release();
      second();
      warnings.length = 0;
      fixture.service.reclaimObsoleteFiles();
      expect(warnings).toEqual([]);
    } finally {
      await fixture.dispose();
    }
  }, 60_000);

  it("refuses to delete through a symlinked thread directory", async () => {
    const fixture = await createFixture();
    try {
      const outside = await mkdtemp(join(tmpdir(), "bb-cold-outside-"));
      try {
        const victim = join(outside, "victim.jsonl.gz");
        await writeFile(victim, "outside file");
        await mkdir(join(fixture.dataDir, "cold-history"), { recursive: true });
        await symlink(outside, join(fixture.dataDir, "cold-history", "linked"));
        fixture.db
          .insert(coldArchiveObsoleteFiles)
          .values({
            deleteAttempts: 0,
            lastError: null,
            nextAttemptAt: 0,
            obsoletedAt: 1,
            relativePath: "cold-history/linked/victim.jsonl.gz",
            threadId: fixture.thread.id,
          })
          .run();

        expect(fixture.service.reclaimObsoleteFiles()).toMatchObject({
          deleted: 0,
          failed: 1,
        });
        expect(existsSync(victim)).toBe(true);
        expect(fixture.registry()).toHaveLength(1);

        await fixture.service.recoverInterruptedMoves();
        expect(existsSync(victim)).toBe(true);
      } finally {
        await rm(outside, { force: true, recursive: true });
      }
    } finally {
      await fixture.dispose();
    }
  });

  it("logs and continues when the cold history directory cannot be listed", async () => {
    const fixture = await createFixture();
    try {
      await writeFile(join(fixture.dataDir, "cold-history"), "not a directory");
      warnings.length = 0;
      await expect(
        fixture.service.recoverInterruptedMoves(),
      ).resolves.toBeUndefined();
      expect(warnings.map((entry) => entry.message)).toEqual([
        "Cold move recovery could not list the cold history directory",
      ]);
    } finally {
      await fixture.dispose();
    }
  });

  it("logs an unreadable thread directory and still cleans the next one", async () => {
    const fixture = await createFixture();
    const locked = join(fixture.dataDir, "cold-history", "locked-thread");
    const stray = join(fixture.dataDir, "cold-history", "stray-thread");
    try {
      await mkdir(locked, { recursive: true });
      await mkdir(stray, { recursive: true });
      await writeFile(join(stray, ".abandoned.partial"), "partial");
      await chmod(locked, 0o000);
      warnings.length = 0;
      await expect(
        fixture.service.recoverInterruptedMoves(),
      ).resolves.toBeUndefined();
      expect(existsSync(join(stray, ".abandoned.partial"))).toBe(false);
      if (process.getuid?.() !== 0) {
        expect(warnings.map((entry) => entry.message)).toContain(
          "Cold move recovery could not list a thread directory",
        );
      }
    } finally {
      await chmod(locked, 0o700).catch(() => undefined);
      await fixture.dispose();
    }
  });

  it("never deletes a file that a cold row still references", async () => {
    const fixture = await createFixture();
    try {
      await moveThread(fixture.service, fixture.thread.id);
      const path = fixture.requirePath();
      fixture.db
        .insert(coldArchiveObsoleteFiles)
        .values({
          nextAttemptAt: 0,
          obsoletedAt: 1,
          relativePath: path,
          threadId: fixture.thread.id,
        })
        .run();

      expect(fixture.service.reclaimObsoleteFiles()).toEqual({
        deleted: 0,
        failed: 0,
        skippedForLease: false,
      });
      expect(existsSync(join(fixture.dataDir, path))).toBe(true);
      expect(fixture.readArchive()).toMatchObject({
        relativePath: path,
        state: "cold",
      });
      await expect(
        restoreHistory(fixture.service, fixture.thread.id),
      ).resolves.toEqual({ state: "ready" });
    } finally {
      await fixture.dispose();
    }
  }, 60_000);

  it.each(["restoring", "failed"] as const)(
    "never deletes the file a %s row references, so a reader of that file is never raced by the sweep",
    async (state) => {
      const fixture = await createFixture();
      try {
        await moveThread(fixture.service, fixture.thread.id);
        const path = fixture.requirePath();
        fixture.db
          .update(coldThreadArchives)
          .set({ state })
          .where(eq(coldThreadArchives.threadId, fixture.thread.id))
          .run();
        fixture.db
          .insert(coldArchiveObsoleteFiles)
          .values({
            nextAttemptAt: 0,
            obsoletedAt: 1,
            relativePath: path,
            threadId: fixture.thread.id,
          })
          .run();

        expect(fixture.service.reclaimObsoleteFiles().deleted).toBe(0);
        expect(existsSync(join(fixture.dataDir, path))).toBe(true);
        expect(fixture.readArchive()).toMatchObject({
          relativePath: path,
          state,
        });
      } finally {
        await fixture.dispose();
      }
    },
  );

  describe("deletion", () => {
    it("removes the file of a cold thread deleted through the real purge path", async () => {
      const harness = await createTestAppHarness({ fileBackedDb: true });
      try {
        const { host } = seedHostSession(harness.deps);
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
        });
        const thread = seedThread(harness.deps, { projectId: project.id });
        markThreadArchived(harness.db, thread.id);
        for (let sequence = 1; sequence <= 3; sequence += 1) {
          seedEvent(harness.deps, {
            data: { message: `cold ${sequence}` },
            scope: threadScope(),
            sequence,
            threadId: thread.id,
            type: "system/error",
          });
        }
        await harness.deps.coldStorage.archiveThread(thread.id);
        const archive = harness.db
          .select()
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, thread.id))
          .get();
        const path = requireArchiveRelativePath(archive ?? { relativePath: null });
        expect(existsSync(join(harness.config.dataDir, path))).toBe(true);

        const response = await harness.app.request(
          `/api/v1/threads/${thread.id}`,
          {
            method: "DELETE",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ childThreadsConfirmed: false }),
          },
        );
        expect(response.status).toBe(200);
        await runThreadPurges(harness.deps);

        expect(getThread(harness.db, thread.id)).toBeNull();
        expect(harness.db.select().from(coldThreadArchives).all()).toEqual([]);
        expect(
          harness.db.select().from(coldArchiveObsoleteFiles).all(),
        ).toEqual([
          expect.objectContaining({ relativePath: path, threadId: thread.id }),
        ]);
        expect(existsSync(join(harness.config.dataDir, path))).toBe(true);

        expect(harness.deps.coldStorage.reclaimObsoleteFiles().deleted).toBe(1);
        expect(existsSync(join(harness.config.dataDir, path))).toBe(false);
        expect(
          harness.db.select().from(coldArchiveObsoleteFiles).all(),
        ).toEqual([]);
      } finally {
        await harness.cleanup();
      }
    }, 60_000);

    it("removes the cold files of every thread of a deleted project", async () => {
      const harness = await createTestAppHarness({ fileBackedDb: true });
      try {
        const { host } = seedHostSession(harness.deps);
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
        });
        const paths: string[] = [];
        for (let index = 0; index < 2; index += 1) {
          const thread = seedThread(harness.deps, { projectId: project.id });
          markThreadArchived(harness.db, thread.id);
          seedEvent(harness.deps, {
            data: { message: `project cold ${index}` },
            scope: threadScope(),
            sequence: 1,
            threadId: thread.id,
            type: "system/error",
          });
          await harness.deps.coldStorage.archiveThread(thread.id);
          const archive = harness.db
            .select()
            .from(coldThreadArchives)
            .where(eq(coldThreadArchives.threadId, thread.id))
            .get();
          paths.push(
            requireArchiveRelativePath(archive ?? { relativePath: null }),
          );
        }
        const hotThread = seedThread(harness.deps, { projectId: project.id });
        expect(
          paths.every((path) =>
            existsSync(join(harness.config.dataDir, path)),
          ),
        ).toBe(true);

        beginProjectDeletion(harness.deps, { projectId: project.id });
        for (let pass = 0; pass < 3; pass += 1) {
          await runThreadLifecycleSweep(harness.deps);
          await runThreadPurges(harness.deps);
          await advanceProjectDeletion(harness.deps, {
            projectId: project.id,
          });
        }

        expect(getThread(harness.db, hotThread.id)).toBeNull();
        expect(harness.db.select().from(coldThreadArchives).all()).toEqual([]);
        expect(
          harness.db
            .select()
            .from(coldArchiveObsoleteFiles)
            .all()
            .map((row) => row.relativePath)
            .sort(),
        ).toEqual([...paths].sort());

        expect(harness.deps.coldStorage.reclaimObsoleteFiles().deleted).toBe(2);
        for (const path of paths) {
          expect(existsSync(join(harness.config.dataDir, path))).toBe(false);
        }
      } finally {
        await harness.cleanup();
      }
    }, 60_000);

    async function seedLargeColdThread(harness: Awaited<ReturnType<typeof createTestAppHarness>>, projectId: string) {
      const thread = seedThread(harness.deps, { projectId });
      markThreadArchived(harness.db, thread.id);
      harness.db
        .insert(events)
        .values(
          Array.from({ length: 12 }, (_, index) => ({
            createdAt: index + 1,
            data: JSON.stringify({
              message: randomBytes(1024 * 1024).toString("base64"),
            }),
            environmentId: null,
            id: `${thread.id}-large-${index}`,
            itemId: null,
            itemKind: null,
            parentToolCallId: null,
            providerThreadId: null,
            scopeKind: "thread" as const,
            sequence: index + 1,
            threadId: thread.id,
            turnId: null,
            type: "system/error" as const,
          })),
        )
        .run();
      await moveThread(harness.deps.coldStorage, thread.id);
      const archive = harness.db
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, thread.id))
        .get();
      return {
        path: requireArchiveRelativePath(archive ?? { relativePath: null }),
        thread,
      };
    }

    async function startRestoreInStaging(
      harness: Awaited<ReturnType<typeof createTestAppHarness>>,
      threadId: string,
    ) {
      expect(harness.deps.coldStorage.request(threadId).state).toBe(
        "restoring",
      );
      const stagingDirectory = join(harness.config.dataDir, ".cold-restore");
      for (let attempt = 0; attempt < 2_000; attempt += 1) {
        const staged = await readdir(stagingDirectory).catch(() => [] as string[]);
        if (staged.some((name) => name.endsWith(".db"))) return stagingDirectory;
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("The restore child never created its staging file.");
    }

    it("cancels a restore in staging when the delete route tombstones the thread, then the purge removes the archive", async () => {
      const harness = await createTestAppHarness({ fileBackedDb: true });
      try {
        const { host } = seedHostSession(harness.deps);
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
        });
        const { path, thread } = await seedLargeColdThread(harness, project.id);
        const stagingDirectory = await startRestoreInStaging(harness, thread.id);
        expect(harness.deps.coldStorage.inspect(thread.id).state).toBe(
          "restoring",
        );

        const response = await harness.app.request(
          `/api/v1/threads/${thread.id}`,
          {
            method: "DELETE",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ childThreadsConfirmed: false }),
          },
        );
        expect(response.status).toBe(200);

        expect(harness.deps.coldStorage.inspect(thread.id).state).not.toBe(
          "restoring",
        );
        expect(await readdir(stagingDirectory)).toEqual([]);
        expect(
          harness.db
            .select()
            .from(events)
            .where(eq(events.threadId, thread.id))
            .all(),
        ).toEqual([]);
        expect(existsSync(join(harness.config.dataDir, path))).toBe(true);
        expect(
          harness.deps.coldStorage.request(thread.id, { retry: true }),
        ).toEqual({ state: "deleted", threadId: thread.id });

        await runThreadPurges(harness.deps);
        expect(getThread(harness.db, thread.id)).toBeNull();
        expect(
          harness.db.select().from(coldArchiveObsoleteFiles).all(),
        ).toEqual([expect.objectContaining({ relativePath: path })]);
        harness.deps.coldStorage.reclaimObsoleteFiles();
        expect(existsSync(join(harness.config.dataDir, path))).toBe(false);
        expect(await readdir(stagingDirectory)).toEqual([]);
      } finally {
        await harness.cleanup();
      }
    }, 90_000);

    it("cancels a restore in staging when project deletion tombstones the thread, then the purge removes the archive", async () => {
      const harness = await createTestAppHarness({ fileBackedDb: true });
      try {
        const { host } = seedHostSession(harness.deps);
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
        });
        const { path, thread } = await seedLargeColdThread(harness, project.id);
        const stagingDirectory = await startRestoreInStaging(harness, thread.id);

        beginProjectDeletion(harness.deps, { projectId: project.id });
        expect(getThread(harness.db, thread.id)?.deletedAt).toEqual(
          expect.any(Number),
        );
        await advanceProjectDeletion(harness.deps, { projectId: project.id });

        expect(harness.deps.coldStorage.inspect(thread.id).state).not.toBe(
          "restoring",
        );
        expect(await readdir(stagingDirectory)).toEqual([]);
        expect(
          harness.db
            .select()
            .from(events)
            .where(eq(events.threadId, thread.id))
            .all(),
        ).toEqual([]);

        for (let pass = 0; pass < 3; pass += 1) {
          await runThreadLifecycleSweep(harness.deps);
          await runThreadPurges(harness.deps);
          await advanceProjectDeletion(harness.deps, {
            projectId: project.id,
          });
        }
        expect(getThread(harness.db, thread.id)).toBeNull();
        harness.deps.coldStorage.reclaimObsoleteFiles();
        expect(existsSync(join(harness.config.dataDir, path))).toBe(false);
        expect(await readdir(stagingDirectory)).toEqual([]);
      } finally {
        await harness.cleanup();
      }
    }, 90_000);

    it("keeps the archive a real restore child is reading, and removes it only after the restore commits", async () => {
      const harness = await createTestAppHarness({ fileBackedDb: true });
      try {
        const { host } = seedHostSession(harness.deps);
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
        });
        const { path, thread } = await seedLargeColdThread(harness, project.id);
        await startRestoreInStaging(harness, thread.id);
        harness.db
          .insert(coldArchiveObsoleteFiles)
          .values({
            nextAttemptAt: 0,
            obsoletedAt: 1,
            relativePath: path,
            threadId: thread.id,
          })
          .run();

        expect(harness.deps.coldStorage.reclaimObsoleteFiles().deleted).toBe(0);
        expect(existsSync(join(harness.config.dataDir, path))).toBe(true);
        expect(harness.deps.coldStorage.inspect(thread.id).state).toBe(
          "restoring",
        );

        await expect(
          harness.deps.coldStorage.waitForHistory(thread.id),
        ).resolves.toEqual({ state: "ready" });
        expect(existsSync(join(harness.config.dataDir, path))).toBe(false);
        expect(
          harness.db.select().from(coldArchiveObsoleteFiles).all(),
        ).toEqual([]);
        expect(
          harness.db
            .select()
            .from(events)
            .where(eq(events.threadId, thread.id))
            .all(),
        ).toHaveLength(12);
      } finally {
        await harness.cleanup();
      }
    }, 90_000);

    it("refuses restore admission for a tombstoned thread to readers and appenders without claiming or starting a child", async () => {
      const fixture = await createFixture();
      try {
        await moveThread(fixture.service, fixture.thread.id);
        const path = fixture.requirePath();
        markThreadDeleted(fixture.db, noopNotifier, {
          threadId: fixture.thread.id,
        });
        const deleted = { state: "deleted", threadId: fixture.thread.id };

        expect(fixture.service.request(fixture.thread.id)).toEqual(deleted);
        expect(
          fixture.service.request(fixture.thread.id, { retry: true }),
        ).toEqual(deleted);
        expect(fixture.service.requestForAppend(fixture.thread.id)).toEqual(
          deleted,
        );
        await expect(
          fixture.service.waitForAppend(fixture.thread.id),
        ).resolves.toEqual(deleted);
        await expect(
          fixture.service.waitForHistory(fixture.thread.id),
        ).resolves.toEqual(deleted);
        expect(() =>
          requireThreadHistoryReady(fixture.service, fixture.thread.id),
        ).toThrow(expect.objectContaining({ body: expect.objectContaining({ code: "thread_not_found" }), status: 404 }));

        expect(fixture.readArchive()).toMatchObject({
          relativePath: path,
          state: "cold",
        });
        expect(existsSync(join(fixture.dataDir, ".cold-restore"))).toBe(false);
        expect(existsSync(join(fixture.dataDir, path))).toBe(true);

        fixture.db
          .update(coldThreadArchives)
          .set({ state: "failed" })
          .where(eq(coldThreadArchives.threadId, fixture.thread.id))
          .run();
        expect(
          fixture.service.request(fixture.thread.id, { retry: true }),
        ).toEqual(deleted);
        expect(fixture.readArchive()?.state).toBe("failed");

        const hotThread = seedThreadWithHistory(
          fixture.db,
          fixture.project.id,
          "hot",
        );
        expect(fixture.service.request(hotThread.id)).toEqual({
          state: "ready",
        });
        markThreadDeleted(fixture.db, noopNotifier, { threadId: hotThread.id });
        expect(fixture.service.request(hotThread.id)).toEqual({
          state: "ready",
        });
      } finally {
        await fixture.dispose();
      }
    });

    it("yields an active move for a deleted thread and leaves no files", async () => {
      let reachPublished: () => void = () => {};
      const published = new Promise<void>((resolve) => {
        reachPublished = resolve;
      });
      let continueMove: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        continueMove = resolve;
      });
      const fixture = await createFixture({
        onMoveStage: async (stage) => {
          if (stage !== "published") return;
          reachPublished();
          await gate;
        },
      });
      try {
        const moving = fixture.service.archiveThread(fixture.thread.id);
        await published;
        expect(await fixture.files()).toHaveLength(1);

        const preparing = fixture.service.prepareThreadDeletion(
          fixture.thread.id,
        );
        continueMove();
        await preparing;

        await expect(moving).resolves.toEqual({ status: "yielded" });
        expect(await fixture.files()).toEqual([]);
        expect(fixture.readArchive()).toBeUndefined();
        expect(fixture.registry()).toEqual([]);
        expect(fixture.hotRows()).toHaveLength(4);
      } finally {
        continueMove();
        await fixture.dispose();
      }
    });

    it("refuses and yields moves of deleted or missing threads with a typed outcome", async () => {
      let reachPublished: () => void = () => {};
      const published = new Promise<void>((resolve) => {
        reachPublished = resolve;
      });
      let continueMove: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        continueMove = resolve;
      });
      const fixture = await createFixture({
        onMoveStage: async (stage) => {
          if (stage !== "published") return;
          reachPublished();
          await gate;
        },
      });
      try {
        await expect(
          fixture.service.archiveThread("thr_missing"),
        ).resolves.toEqual({ status: "thread-unavailable" });

        const moving = fixture.service.archiveThread(fixture.thread.id);
        await published;
        markThreadDeleted(fixture.db, noopNotifier, {
          threadId: fixture.thread.id,
        });
        continueMove();
        await expect(moving).resolves.toEqual({ status: "yielded" });
        expect(await fixture.files()).toEqual([]);
        expect(fixture.readArchive()).toBeUndefined();

        await expect(
          fixture.service.archiveThread(fixture.thread.id),
        ).resolves.toEqual({ status: "thread-unavailable" });
        expect(await fixture.files()).toEqual([]);
      } finally {
        continueMove();
        await fixture.dispose();
      }
    });
  });

  describe("retained output", () => {
    const expiresAt = 1_000;

    it("keeps the owning event and output across a restore before expiry and drops the output after expiry", async () => {
      const fixture = await createFixture();
      try {
        fixture.db
          .insert(retainedEventOutputs)
          .values({
            eventId: "life-history-3",
            expiresAt,
            outputPath: "aggregatedOutput",
            value: "retained output",
          })
          .run();
        const baseline = fixture.hotRows();
        const retainedBaseline = fixture.db
          .select()
          .from(retainedEventOutputs)
          .all();
        const ownerBaseline = baseline.find(
          (row) => row.id === "life-history-3",
        );
        expect(retainedBaseline).toHaveLength(1);

        const first = await moveThread(fixture.service, fixture.thread.id);
        expect(first.movedRows).toBe(2);
        expect(
          fixture.hotRows().map((row) => row.id),
        ).toEqual(["life-identity", "life-history-3"]);

        expect(
          deleteExpiredRetainedEventOutputs(fixture.db, {
            expiredAtOrBefore: expiresAt - 1,
            limit: 10,
          }),
        ).toEqual({ deleted: 0, threadIds: [] });
        await expect(
          restoreHistory(fixture.service, fixture.thread.id),
        ).resolves.toEqual({ state: "ready" });
        expect(fixture.hotRows()).toEqual(baseline);
        expect(fixture.db.select().from(retainedEventOutputs).all()).toEqual(
          retainedBaseline,
        );

        await moveThread(fixture.service, fixture.thread.id);
        expect(
          deleteExpiredRetainedEventOutputs(fixture.db, {
            expiredAtOrBefore: expiresAt,
            limit: 10,
          }),
        ).toEqual({ deleted: 1, threadIds: [fixture.thread.id] });
        expect(
          fixture.hotRows().find((row) => row.id === "life-history-3"),
        ).toEqual(ownerBaseline);

        await expect(
          restoreHistory(fixture.service, fixture.thread.id),
        ).resolves.toEqual({ state: "ready" });
        expect(fixture.db.select().from(retainedEventOutputs).all()).toEqual([]);
        expect(fixture.hotRows()).toEqual(baseline);
      } finally {
        await fixture.dispose();
      }
    }, 90_000);
  });

  describe("startup recovery of move files", () => {
    it("keeps registry-listed and non-hot-referenced files and removes stray files and empty directories", async () => {
      const fixture = await createFixture();
      try {
        await moveThread(fixture.service, fixture.thread.id);
        const referencedPath = fixture.requirePath();
        const referenced = referencedPath.split("/").at(-1) ?? "";
        const registered = "registered.jsonl.gz";
        const stray = "stray.jsonl.gz";
        const partial = ".stray.partial";
        const unrelated = "operator-notes.txt";
        for (const name of [registered, stray, partial, unrelated]) {
          await writeFile(join(fixture.threadDirectory, name), "x");
        }
        fixture.db
          .insert(coldArchiveObsoleteFiles)
          .values({
            nextAttemptAt: 0,
            obsoletedAt: 1,
            relativePath: `cold-history/${fixture.thread.id}/${registered}`,
            threadId: fixture.thread.id,
          })
          .run();

        const deletedThreadDirectory = join(
          fixture.dataDir,
          "cold-history",
          "thr_deleted",
        );
        await mkdir(deletedThreadDirectory);
        await writeFile(join(deletedThreadDirectory, "owned.jsonl.gz"), "x");
        await writeFile(join(deletedThreadDirectory, "stale.jsonl.gz"), "x");
        fixture.db
          .insert(coldArchiveObsoleteFiles)
          .values({
            nextAttemptAt: 0,
            obsoletedAt: 1,
            relativePath: "cold-history/thr_deleted/owned.jsonl.gz",
            threadId: "thr_deleted",
          })
          .run();
        const emptyDirectory = join(fixture.dataDir, "cold-history", "thr_empty");
        await mkdir(emptyDirectory);
        const strayOnlyDirectory = join(
          fixture.dataDir,
          "cold-history",
          "thr_stray_only",
        );
        await mkdir(strayOnlyDirectory);
        await writeFile(join(strayOnlyDirectory, "stale.jsonl.gz"), "x");

        await fixture.service.recoverInterruptedMoves();

        expect((await fixture.files()).sort()).toEqual(
          [referenced, registered, unrelated].sort(),
        );
        expect(await readdir(deletedThreadDirectory)).toEqual(["owned.jsonl.gz"]);
        expect(existsSync(emptyDirectory)).toBe(false);
        expect(existsSync(strayOnlyDirectory)).toBe(false);
        await expect(
          restoreHistory(fixture.service, fixture.thread.id),
        ).resolves.toEqual({ state: "ready" });
      } finally {
        await fixture.dispose();
      }
    }, 60_000);

    it("does not protect a stray file by the null path of a hot row", async () => {
      const fixture = await createFixture();
      try {
        await moveThread(fixture.service, fixture.thread.id);
        await restoreHistory(fixture.service, fixture.thread.id);
        await mkdir(fixture.threadDirectory, { recursive: true });
        await writeFile(join(fixture.threadDirectory, "left-over.jsonl.gz"), "x");

        await fixture.service.recoverInterruptedMoves();

        expect(existsSync(fixture.threadDirectory)).toBe(false);
      } finally {
        await fixture.dispose();
      }
    }, 60_000);
  });
});
