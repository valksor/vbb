import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createConnection,
  createProject,
  coldThreadArchives,
  events,
  noopNotifier,
  threads,
  upsertHost,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import { eq } from "drizzle-orm";
import { createColdStorageRestoreCoordinator } from "../../../src/services/threads/cold-storage-restore.js";
import { requireArchiveRelativePath } from "../../helpers/cold-archive-path.js";
import { createColdStorageService } from "../../../src/services/threads/cold-storage.js";
import { createArchivedThread } from "../../helpers/archived-thread.js";

describe("cold storage restore coordinator", () => {
  it("rolls back an actual SQLITE_FULL restore and retries after capacity returns", async () => {
    const fixture = await createCoordinatorFixture(1_024);
    const coordinator = fixture.createCoordinator();
    try {
      fixture.db.$client.pragma("busy_timeout = 211");
      fixture.db.$client.exec("VACUUM");
      const pageCount = fixture.db.$client.pragma("page_count", {
        simple: true,
      });
      if (typeof pageCount !== "number")
        throw new Error("SQLite page_count is invalid.");
      fixture.db.$client.pragma(`max_page_count = ${pageCount}`);
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toMatchObject({
        category: "insufficient_space",
        kind: "retryable",
        state: "failed",
      });
      expect(coordinator.inspect(fixture.threadId)).toMatchObject({
        state: "failed",
      });
      expect(fixture.db.$client.pragma("busy_timeout", { simple: true })).toBe(
        211,
      );
      expect(await readFile(fixture.archivePath)).toEqual(fixture.archiveBytes);
      expect(
        fixture.db
          .select()
          .from(events)
          .where(eq(events.threadId, fixture.threadId))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(fixture.retainedRows);
      fixture.db.$client.pragma("max_page_count = 4294967294");
      expect(
        coordinator.request(fixture.threadId, { retry: true }),
      ).toMatchObject({ state: "restoring" });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toEqual({ state: "ready" });
      expect(
        fixture.db
          .select()
          .from(events)
          .where(eq(events.threadId, fixture.threadId))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(fixture.rows);
    } finally {
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 45_000);

  it("requires an explicit retry after archive corruption is repaired", async () => {
    const fixture = await createCoordinatorFixture(8);
    const coordinator = fixture.createCoordinator();
    try {
      await writeFile(fixture.archivePath, "corrupt archive");
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toMatchObject({
        category: "unverified_history",
        kind: "permanent",
        state: "failed",
      });
      expect(coordinator.inspect(fixture.threadId)).toMatchObject({
        state: "failed",
      });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toMatchObject({ state: "failed" });
      expect(await stagingArtifacts(fixture.dataDir)).toEqual([]);
      await writeFile(fixture.archivePath, fixture.archiveBytes);
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "failed",
      });
      expect(
        coordinator.request(fixture.threadId, { retry: true }),
      ).toMatchObject({ state: "restoring" });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toEqual({ state: "ready" });
      expect(
        fixture.db
          .select()
          .from(events)
          .where(eq(events.threadId, fixture.threadId))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(fixture.rows);
    } finally {
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 30_000);

  it("re-admits a retryable failure only after a doubling backoff capped at 30 minutes", async () => {
    const fixture = await createCoordinatorFixture(2);
    let clock = 1_000_000;
    const coordinator = fixture.createCoordinator(() => clock);
    try {
      fixture.db
        .update(coldThreadArchives)
        .set({ uncompressedBytes: Number.MAX_SAFE_INTEGER })
        .where(eq(coldThreadArchives.threadId, fixture.threadId))
        .run();
      const delaysSeconds: number[] = [];
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const requested = coordinator.request(fixture.threadId);
        expect(requested).toMatchObject({ state: "restoring" });
        const failed = await coordinator.waitForHistory(fixture.threadId);
        if (failed.state !== "failed" || failed.nextRetryAt === null)
          throw new Error("Expected a retryable restore failure.");
        expect(failed).toMatchObject({
          category: "insufficient_space",
          kind: "retryable",
        });
        delaysSeconds.push((failed.nextRetryAt - clock) / 1000);
        clock = failed.nextRetryAt - 1;
        expect(coordinator.request(fixture.threadId)).toMatchObject({
          nextRetryAt: failed.nextRetryAt,
          state: "failed",
        });
        clock = failed.nextRetryAt;
      }
      expect(delaysSeconds).toEqual([30, 60, 120, 240, 480, 960, 1800, 1800]);
      expect(
        fixture.db
          .select({
            kind: coldThreadArchives.lastFailureKind,
            reason: coldThreadArchives.lastFailure,
          })
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, fixture.threadId))
          .get(),
      ).toEqual({ kind: "retryable", reason: "insufficient_space" });
    } finally {
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 45_000);

  it("persists a failure that could not be saved and restarts the restore once its retry time passes", async () => {
    const fixture = await createCoordinatorFixture(2);
    let clock = 1_000_000;
    const coordinator = fixture.createCoordinator(() => clock);
    const blocker = join(fixture.dataDir, ".cold-restore");
    try {
      await writeFile(blocker, "not a directory");
      fixture.db.$client.exec(
        `CREATE TRIGGER block_failed_status BEFORE UPDATE ON cold_thread_archives
         WHEN NEW.state = 'failed' BEGIN SELECT RAISE(ABORT, 'forced'); END`,
      );
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      const failed = await coordinator.waitForHistory(fixture.threadId);
      expect(failed).toMatchObject({
        category: "unknown",
        kind: "retryable",
        nextRetryAt: clock + 30_000,
        state: "failed",
      });
      expect(
        fixture.db
          .select({ state: coldThreadArchives.state })
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, fixture.threadId))
          .get(),
      ).toEqual({ state: "restoring" });

      fixture.db.$client.exec("DROP TRIGGER block_failed_status");
      await rm(blocker);
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        nextRetryAt: clock + 30_000,
        state: "failed",
      });
      const failedAt = clock + 30_000;
      clock = failedAt;
      fixture.db.$client.exec(
        `CREATE TRIGGER block_claim BEFORE UPDATE ON cold_thread_archives
         WHEN NEW.state = 'restoring' BEGIN SELECT RAISE(ABORT, 'claim blocked'); END`,
      );
      expect(() => coordinator.request(fixture.threadId)).toThrow(
        "claim blocked",
      );
      expect(
        fixture.db
          .select({
            lastFailure: coldThreadArchives.lastFailure,
            lastFailureKind: coldThreadArchives.lastFailureKind,
            nextRetryAt: coldThreadArchives.nextRetryAt,
            state: coldThreadArchives.state,
          })
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, fixture.threadId))
          .get(),
      ).toEqual({
        lastFailure: "unknown",
        lastFailureKind: "retryable",
        nextRetryAt: failedAt,
        state: "failed",
      });
      fixture.db.$client.exec("DROP TRIGGER block_claim");
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toEqual({ state: "ready" });
    } finally {
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 30_000);

  it("re-admits a failed row written without a failure kind or retry time on the next plain request", async () => {
    const fixture = await createCoordinatorFixture(2);
    const coordinator = fixture.createCoordinator();
    try {
      fixture.db
        .update(coldThreadArchives)
        .set({
          lastFailure: "Restore child exited before publication: 1; boom",
          lastFailureKind: null,
          nextRetryAt: null,
          state: "failed",
        })
        .where(eq(coldThreadArchives.threadId, fixture.threadId))
        .run();
      expect(coordinator.inspect(fixture.threadId)).toMatchObject({
        category: "unknown",
        kind: "retryable",
        nextRetryAt: null,
        state: "failed",
      });

      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toEqual({ state: "ready" });
    } finally {
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 30_000);

  it("re-admits a disk-full failure before its retry time only when space is available again", async () => {
    const fixture = await createCoordinatorFixture(2);
    const clock = 1_000_000;
    const coordinator = fixture.createCoordinator(() => clock);
    try {
      const archived = fixture.db
        .select({ bytes: coldThreadArchives.uncompressedBytes })
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, fixture.threadId))
        .get();
      if (archived === undefined) throw new Error("Archive descriptor missing.");
      fixture.db
        .update(coldThreadArchives)
        .set({ uncompressedBytes: Number.MAX_SAFE_INTEGER })
        .where(eq(coldThreadArchives.threadId, fixture.threadId))
        .run();
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      const failed = await coordinator.waitForHistory(fixture.threadId);
      expect(failed).toMatchObject({
        category: "insufficient_space",
        nextRetryAt: clock + 30_000,
        state: "failed",
      });

      expect(coordinator.request(fixture.threadId)).toEqual(failed);
      expect(coordinator.request(fixture.threadId)).toEqual(failed);

      fixture.db
        .update(coldThreadArchives)
        .set({ uncompressedBytes: archived.bytes })
        .where(eq(coldThreadArchives.threadId, fixture.threadId))
        .run();
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toEqual({ state: "ready" });
    } finally {
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 30_000);

  it("starts no restore child on an explicit retry while the disk is still full and starts one once space is back", async () => {
    const fixture = await createCoordinatorFixture(2);
    let clock = 1_000_000;
    const coordinator = fixture.createCoordinator(() => clock);
    try {
      const archived = fixture.db
        .select({ bytes: coldThreadArchives.uncompressedBytes })
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, fixture.threadId))
        .get();
      if (archived === undefined) throw new Error("Archive descriptor missing.");
      fixture.db
        .update(coldThreadArchives)
        .set({ uncompressedBytes: Number.MAX_SAFE_INTEGER })
        .where(eq(coldThreadArchives.threadId, fixture.threadId))
        .run();
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      const failed = await coordinator.waitForHistory(fixture.threadId);
      expect(failed).toMatchObject({
        category: "insufficient_space",
        state: "failed",
      });
      for (let attempt = 0; attempt < 5; attempt += 1) {
        clock += 60_000;
        expect(
          coordinator.request(fixture.threadId, { retry: true }),
        ).toEqual(failed);
        expect(coordinator.hasActiveRestore()).toBe(false);
      }
      expect(coordinator.inspect(fixture.threadId)).toEqual(failed);

      fixture.db
        .update(coldThreadArchives)
        .set({ uncompressedBytes: archived.bytes })
        .where(eq(coldThreadArchives.threadId, fixture.threadId))
        .run();
      expect(
        coordinator.request(fixture.threadId, { retry: true }),
      ).toMatchObject({ state: "restoring" });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toEqual({ state: "ready" });
    } finally {
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 30_000);

  it("spaces explicit retries of one thread at least ten seconds apart", async () => {
    const fixture = await createCoordinatorFixture(8);
    let clock = 5_000_000;
    const coordinator = fixture.createCoordinator(() => clock);
    try {
      await writeFile(fixture.archivePath, "corrupt archive");
      expect(
        coordinator.request(fixture.threadId, { retry: true }),
      ).toMatchObject({ state: "restoring" });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toMatchObject({ kind: "permanent", state: "failed" });
      await writeFile(fixture.archivePath, fixture.archiveBytes);

      clock += 9_999;
      expect(
        coordinator.request(fixture.threadId, { retry: true }),
      ).toMatchObject({ state: "failed" });
      expect(coordinator.hasActiveRestore()).toBe(false);

      clock += 1;
      expect(
        coordinator.request(fixture.threadId, { retry: true }),
      ).toMatchObject({ state: "restoring" });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toEqual({ state: "ready" });
    } finally {
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 30_000);

  it("reports a thread with hot history as ready while the coordinator is recovering or disposed", async () => {
    const fixture = await createCoordinatorFixture(2);
    const coordinator = fixture.createCoordinator();
    try {
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toEqual({ state: "ready" });
      const recovery = coordinator.recoverInterruptedRestores();
      expect(coordinator.request(fixture.threadId)).toEqual({
        state: "ready",
      });
      await recovery;
      await coordinator.dispose();
      expect(coordinator.request(fixture.threadId)).toEqual({
        state: "ready",
      });
    } finally {
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 30_000);

  it("keeps only the last 2,048 characters of a crashed child's stderr in the failure", async () => {
    const fixture = await createCoordinatorFixture(2);
    const crashScript = join(fixture.dataDir, "crash-child.cjs");
    const previous = process.env["NODE_OPTIONS"];
    const warnings: Array<{ err?: unknown }> = [];
    const coordinator = createColdStorageRestoreCoordinator({
      dataDir: fixture.dataDir,
      databasePath: join(fixture.dataDir, "bb.db"),
      db: fixture.db,
      logger: { warn: (data) => warnings.push(data) },
      notifyHistoryRewritten: () => {},
      onRestored: () => {},
    });
    try {
      await writeFile(
        crashScript,
        'require("node:fs").writeSync(2, "x".repeat(10000) + "TAIL"); process.exit(3);',
      );
      process.env["NODE_OPTIONS"] = `--require ${crashScript}`;
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toMatchObject({ category: "child_exit", state: "failed" });
      const logged = warnings.find(
        (entry) => entry.err instanceof Error,
      )?.err;
      if (!(logged instanceof Error))
        throw new Error("Expected the restore failure to be logged.");
      expect(logged.message).toMatch(/exited before publication: 3; x+TAIL$/);
      expect(logged.message.length).toBeLessThan(2_048 + 100);
    } finally {
      if (previous === undefined) delete process.env["NODE_OPTIONS"];
      else process.env["NODE_OPTIONS"] = previous;
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 30_000);

  it("resumes an interrupted restore on the next plain request after startup recovery", async () => {
    const fixture = await createCoordinatorFixture(8);
    const coordinator = fixture.createCoordinator();
    try {
      fixture.db
        .update(coldThreadArchives)
        .set({ state: "restoring" })
        .where(eq(coldThreadArchives.threadId, fixture.threadId))
        .run();
      await coordinator.recoverInterruptedRestores();
      expect(
        fixture.db
          .select({
            kind: coldThreadArchives.lastFailureKind,
            reason: coldThreadArchives.lastFailure,
          })
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, fixture.threadId))
          .get(),
      ).toEqual({ kind: "retryable", reason: "interrupted" });
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toEqual({ state: "ready" });
      expect(
        fixture.db
          .select({
            kind: coldThreadArchives.lastFailureKind,
            reason: coldThreadArchives.lastFailure,
          })
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, fixture.threadId))
          .get(),
      ).toEqual({ kind: null, reason: null });
    } finally {
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 30_000);

  it("recovers persisted claims and recognized staging files without deleting unrelated files", async () => {
    const fixture = await createCoordinatorFixture(8);
    const coordinator = fixture.createCoordinator();
    const root = join(fixture.dataDir, ".cold-restore");
    const stage = `${randomUUID()}.db`;
    try {
      await mkdir(root, { recursive: true });
      await Promise.all([
        writeFile(join(root, stage), "staging"),
        writeFile(join(root, `${stage}-wal`), "wal"),
        writeFile(join(root, `${stage}-journal`), "journal"),
        writeFile(join(root, "preserve-me.db"), "preserve"),
      ]);
      fixture.db
        .update(coldThreadArchives)
        .set({ state: "restoring" })
        .where(eq(coldThreadArchives.threadId, fixture.threadId))
        .run();
      const recovery = coordinator.recoverInterruptedRestores();
      expect(coordinator.request(fixture.threadId)).toEqual({
        reason: "unavailable",
        retryable: true,
        state: "busy",
        threadId: fixture.threadId,
      });
      await recovery;
      expect(await readdir(root)).toEqual(["preserve-me.db"]);
      expect(coordinator.inspect(fixture.threadId)).toEqual({
        category: "interrupted",
        kind: "retryable",
        nextRetryAt: expect.any(Number),
        state: "failed",
        threadId: fixture.threadId,
      });
    } finally {
      await coordinator.dispose();
      await fixture.dispose();
    }
  });

  it("does not recover over an active claim owned by this coordinator", async () => {
    const fixture = await createCoordinatorFixture(4_096);
    const coordinator = fixture.createCoordinator();
    try {
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      await expect
        .poll(() => coordinator.inspect(fixture.threadId).state, {
          interval: 10,
          timeout: 15_000,
        })
        .toBe("restoring");
      await coordinator.recoverInterruptedRestores();
      expect(coordinator.inspect(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      await expect(
        coordinator.waitForHistory(fixture.threadId),
      ).resolves.toEqual({ state: "ready" });
      expect(
        fixture.db
          .select()
          .from(events)
          .where(eq(events.threadId, fixture.threadId))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(fixture.rows);
    } finally {
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 45_000);

  it("persists or remembers capacity failures and retries after repair", async () => {
    for (const queryOnly of [false, true]) {
      const dataDir = await mkdtemp(
        join(tmpdir(), "bb-cold-restore-capacity-"),
      );
      const databasePath = join(dataDir, "bb.db");
      const setup = createMigratedConnection();
      let db: ReturnType<typeof createConnection> | undefined;
      let coordinator:
        | ReturnType<typeof createColdStorageRestoreCoordinator>
        | undefined;
      let queryOnlyEnabled = false;
      const warnings: unknown[] = [];
      try {
        const host = upsertHost(setup, noopNotifier, { name: "capacity host" });
        const { project } = createProject(setup, noopNotifier, {
          name: "capacity project",
          source: {
            hostId: host.id,
            path: "/tmp/capacity",
            type: "local_path",
          },
        });
        const thread = createArchivedThread(setup, noopNotifier, {
          projectId: project.id,
          providerId: "capacity",
        });
        const rows = [
          {
            createdAt: 1,
            data: JSON.stringify({ providerThreadId: "capacity-provider" }),
            environmentId: null,
            id: "capacity-identity",
            itemId: null,
            itemKind: null,
            parentToolCallId: null,
            providerThreadId: "capacity-provider",
            scopeKind: "thread" as const,
            sequence: 1,
            threadId: thread.id,
            turnId: null,
            type: "thread/identity" as const,
          },
          {
            createdAt: 2,
            data: JSON.stringify({ message: "capacity history" }),
            environmentId: null,
            id: "capacity-history",
            itemId: null,
            itemKind: null,
            parentToolCallId: null,
            providerThreadId: null,
            scopeKind: "thread" as const,
            sequence: 2,
            threadId: thread.id,
            turnId: null,
            type: "system/error" as const,
          },
        ];
        setup.insert(events).values(rows).run();
        const storage = createColdStorageService({
          dataDir,
          databasePath,
          db: setup,
          logger: { warn: () => {} },
          notifyHistoryRewritten: () => {},
        });
        await storage.archiveThread(thread.id);
        await writeFile(databasePath, setup.$client.serialize());
        setup.$client.close();
        db = createConnection(databasePath);
        const descriptor = db
          .select()
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, thread.id))
          .get();
        if (descriptor === undefined)
          throw new Error("Archive descriptor missing.");
        const source = await import("node:fs/promises").then(({ readFile }) =>
          readFile(join(dataDir, requireArchiveRelativePath(descriptor))),
        );
        const hotRows = db
          .select()
          .from(events)
          .where(eq(events.threadId, thread.id))
          .orderBy(events.sequence)
          .all();
        db.update(coldThreadArchives)
          .set({ uncompressedBytes: Number.MAX_SAFE_INTEGER })
          .where(eq(coldThreadArchives.threadId, thread.id))
          .run();
        coordinator = createColdStorageRestoreCoordinator({
          dataDir,
          databasePath,
          db,
          logger: { warn: (data) => warnings.push(data) },
          notifyHistoryRewritten: () => {},
          onRestored: () => {},
        });
        expect(coordinator.request(thread.id)).toMatchObject({
          state: "restoring",
        });
        if (queryOnly) {
          db.$client.pragma("query_only = ON");
          queryOnlyEnabled = true;
        }
        await expect(
          coordinator.waitForHistory(thread.id),
        ).resolves.toMatchObject({
          category: "insufficient_space",
          kind: "retryable",
          state: "failed",
        });
        expect(
          db
            .select({ state: coldThreadArchives.state })
            .from(coldThreadArchives)
            .where(eq(coldThreadArchives.threadId, thread.id))
            .get(),
        ).toEqual({ state: queryOnly ? "restoring" : "failed" });
        if (queryOnly) {
          expect(warnings).toHaveLength(2);
          db.$client.pragma("query_only = OFF");
          queryOnlyEnabled = false;
        }
        expect(
          await import("node:fs/promises").then(({ readFile }) =>
            readFile(join(dataDir, requireArchiveRelativePath(descriptor))),
          ),
        ).toEqual(source);
        expect(
          db
            .select()
            .from(events)
            .where(eq(events.threadId, thread.id))
            .orderBy(events.sequence)
            .all(),
        ).toEqual(hotRows);
        db.update(coldThreadArchives)
          .set({ uncompressedBytes: descriptor.uncompressedBytes })
          .where(eq(coldThreadArchives.threadId, thread.id))
          .run();
        expect(coordinator.request(thread.id, { retry: true })).toMatchObject({
          state: "restoring",
        });
        await expect(coordinator.waitForHistory(thread.id)).resolves.toEqual({
          state: "ready",
        });
        expect(
          db
            .select()
            .from(events)
            .where(eq(events.threadId, thread.id))
            .orderBy(events.sequence)
            .all(),
        ).toEqual(rows);
      } finally {
        if (queryOnlyEnabled) db?.$client.pragma("query_only = OFF");
        await coordinator?.dispose();
        db?.$client.close();
        await rm(dataDir, { force: true, recursive: true });
      }
    }
  }, 45_000);

  it("shares one admission, keeps another archive cold, and restores both exact histories", async () => {
    const dataDir = await mkdtemp(
      join(tmpdir(), "bb-cold-restore-coordinator-"),
    );
    const databasePath = join(dataDir, "bb.db");
    const setup = createMigratedConnection();
    let setupOpen = true;
    let db: ReturnType<typeof createConnection> | undefined;
    let coordinator:
      | ReturnType<typeof createColdStorageRestoreCoordinator>
      | undefined;
    try {
      const host = upsertHost(setup, noopNotifier, {
        name: "coordinator host",
      });
      const { project } = createProject(setup, noopNotifier, {
        name: "coordinator project",
        source: {
          hostId: host.id,
          path: "/tmp/coordinator",
          type: "local_path",
        },
      });
      const first = createArchivedThread(setup, noopNotifier, {
        projectId: project.id,
        providerId: "first",
      });
      const second = createArchivedThread(setup, noopNotifier, {
        projectId: project.id,
        providerId: "second",
      });
      const firstRows = [
        {
          createdAt: 1,
          data: JSON.stringify({ providerThreadId: "first-provider" }),
          environmentId: null,
          id: "first-identity",
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: "first-provider",
          scopeKind: "thread" as const,
          sequence: 1,
          threadId: first.id,
          turnId: null,
          type: "thread/identity" as const,
        },
        {
          createdAt: 2,
          data: JSON.stringify({ message: "first history" }),
          environmentId: null,
          id: "first-history",
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: null,
          scopeKind: "thread" as const,
          sequence: 2,
          threadId: first.id,
          turnId: null,
          type: "system/error" as const,
        },
      ];
      const secondRows = [
        {
          createdAt: 3,
          data: JSON.stringify({ providerThreadId: "second-provider" }),
          environmentId: null,
          id: "second-identity",
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: "second-provider",
          scopeKind: "thread" as const,
          sequence: 1,
          threadId: second.id,
          turnId: null,
          type: "thread/identity" as const,
        },
        {
          createdAt: 4,
          data: JSON.stringify({ message: "second history" }),
          environmentId: null,
          id: "second-history",
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: null,
          scopeKind: "thread" as const,
          sequence: 2,
          threadId: second.id,
          turnId: null,
          type: "system/error" as const,
        },
      ];
      setup
        .insert(events)
        .values([...firstRows, ...secondRows])
        .run();
      const storage = createColdStorageService({
        dataDir,
        databasePath,
        db: setup,
        logger: { warn: () => {} },
        notifyHistoryRewritten: () => {},
      });
      await storage.archiveThread(first.id);
      await storage.archiveThread(second.id);
      await writeFile(databasePath, setup.$client.serialize());
      setup.$client.close();
      setupOpen = false;
      db = createConnection(databasePath);
      coordinator = createColdStorageRestoreCoordinator({
        dataDir,
        databasePath,
        db,
        logger: { warn: () => {} },
        notifyHistoryRewritten: () => {},
          onRestored: () => {},
      });
      const firstRequest = coordinator.request(first.id);
      expect(firstRequest.state).toBe("restoring");
      if (firstRequest.state !== "restoring")
        throw new Error("First restore was not admitted.");
      expect(coordinator.request(first.id)).toMatchObject({
        jobId: firstRequest.jobId,
        state: "restoring",
      });
      expect(coordinator.request(second.id)).toEqual({
        reason: "another_restore",
        retryable: true,
        state: "busy",
        threadId: second.id,
      });
      expect(coordinator.inspect(second.id)).toEqual({
        state: "cold",
        threadId: second.id,
      });
      const alreadyClosed = new AbortController();
      const alreadyClosedReason = new Error("Already closed.");
      const alreadyClosedListeners = getEventListeners(
        alreadyClosed.signal,
        "abort",
      ).length;
      alreadyClosed.abort(alreadyClosedReason);
      await expect(
        coordinator.waitForHistory(first.id, alreadyClosed.signal),
      ).rejects.toBe(alreadyClosedReason);
      expect(getEventListeners(alreadyClosed.signal, "abort")).toHaveLength(
        alreadyClosedListeners,
      );
      const controller = new AbortController();
      const reason = new Error("Reader closed.");
      const liveController = new AbortController();
      const cancelledListeners = getEventListeners(
        controller.signal,
        "abort",
      ).length;
      const liveListeners = getEventListeners(
        liveController.signal,
        "abort",
      ).length;
      const cancelled = coordinator.waitForHistory(first.id, controller.signal);
      const cancelledExpectation = expect(cancelled).rejects.toBe(reason);
      const live = coordinator.waitForHistory(first.id, liveController.signal);
      controller.abort(reason);
      await cancelledExpectation;
      await expect(live).resolves.toEqual({ state: "ready" });
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(
        cancelledListeners,
      );
      expect(getEventListeners(liveController.signal, "abort")).toHaveLength(
        liveListeners,
      );
      expect(
        db
          .select()
          .from(events)
          .where(eq(events.threadId, first.id))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(firstRows);
      await expect(coordinator.waitForHistory(second.id)).resolves.toEqual({
        state: "ready",
      });
      expect(
        db
          .select()
          .from(events)
          .where(eq(events.threadId, second.id))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(secondRows);
    } finally {
      await coordinator?.dispose();
      db?.$client.close();
      if (setupOpen) setup.$client.close();
      await rm(dataDir, { force: true, recursive: true });
    }
  }, 30_000);

  it("lets another thread's main-connection writes through while a restore publishes", async () => {
    const fixture = await createCoordinatorFixture(20_000);
    const coordinator = fixture.createCoordinator();
    try {
      const busyTimeout = fixture.db.$client.pragma("busy_timeout", {
        simple: true,
      });
      const owner = fixture.db
        .select({ projectId: threads.projectId })
        .from(threads)
        .where(eq(threads.id, fixture.threadId))
        .get();
      if (owner === undefined) throw new Error("Fixture thread is missing.");
      const other = createArchivedThread(fixture.db, noopNotifier, {
        projectId: owner.projectId,
        providerId: "other",
      });
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      let writesWhilePublishing = 0;
      const failures: unknown[] = [];
      await expect
        .poll(
          () => {
            const state = coordinator.inspect(fixture.threadId);
            if (state.state === "ready") return true;
            if (state.state === "restoring" && state.phase === "publishing") {
              try {
                fixture.db
                  .update(threads)
                  .set({ title: `write ${writesWhilePublishing}` })
                  .where(eq(threads.id, other.id))
                  .run();
                writesWhilePublishing += 1;
              } catch (error) {
                failures.push(error);
              }
            }
            return false;
          },
          { interval: 1, timeout: 30_000 },
        )
        .toBe(true);
      expect(failures).toEqual([]);
      expect(writesWhilePublishing).toBeGreaterThan(0);
      expect(fixture.db.$client.pragma("busy_timeout", { simple: true })).toBe(
        busyTimeout,
      );
      expect(
        fixture.db
          .select()
          .from(events)
          .where(eq(events.threadId, fixture.threadId))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(fixture.rows);
    } finally {
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 60_000);

  it("settles immediate disposal during preflight without starting late work", async () => {
    const fixture = await createCoordinatorFixture(2);
    const coordinator = fixture.createCoordinator();
    let retry:
      | ReturnType<typeof createColdStorageRestoreCoordinator>
      | undefined;
    try {
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      await expect(coordinator.dispose()).resolves.toBeUndefined();
      expect(await stagingArtifacts(fixture.dataDir)).toEqual([]);
      expect(await readFile(fixture.archivePath)).toEqual(fixture.archiveBytes);
      expect(
        fixture.db
          .select()
          .from(events)
          .where(eq(events.threadId, fixture.threadId))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(fixture.retainedRows);
      retry = fixture.createCoordinator();
      expect(retry.request(fixture.threadId, { retry: true })).toMatchObject({
        state: "restoring",
      });
      await expect(retry.waitForHistory(fixture.threadId)).resolves.toEqual({
        state: "ready",
      });
    } finally {
      await retry?.dispose();
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 30_000);

  it("closes and cleans an active staging child during disposal", async () => {
    const fixture = await createCoordinatorFixture(4_096);
    const coordinator = fixture.createCoordinator();
    let retry:
      | ReturnType<typeof createColdStorageRestoreCoordinator>
      | undefined;
    try {
      fixture.db.$client.pragma("busy_timeout = 173");
      expect(coordinator.request(fixture.threadId)).toMatchObject({
        state: "restoring",
      });
      await expect
        .poll(
          () => {
            const state = coordinator.inspect(fixture.threadId);
            return (
              state.state === "restoring" &&
              state.phase === "staging" &&
              state.processedRows > 0 &&
              state.processedRows < state.totalRows
            );
          },
          { interval: 10, timeout: 15_000 },
        )
        .toBe(true);
      await expect(coordinator.dispose()).resolves.toBeUndefined();
      expect(fixture.db.$client.pragma("busy_timeout", { simple: true })).toBe(
        173,
      );
      expect(await stagingArtifacts(fixture.dataDir)).toEqual([]);
      expect(await readFile(fixture.archivePath)).toEqual(fixture.archiveBytes);
      expect(
        fixture.db
          .select()
          .from(events)
          .where(eq(events.threadId, fixture.threadId))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(fixture.retainedRows);
      retry = fixture.createCoordinator();
      expect(retry.request(fixture.threadId, { retry: true })).toMatchObject({
        state: "restoring",
      });
      await expect(retry.waitForHistory(fixture.threadId)).resolves.toEqual({
        state: "ready",
      });
    } finally {
      await retry?.dispose();
      await coordinator.dispose();
      await fixture.dispose();
    }
  }, 45_000);
});

async function createCoordinatorFixture(rowCount: number) {
  const dataDir = await mkdtemp(join(tmpdir(), "bb-cold-restore-fixture-"));
  const databasePath = join(dataDir, "bb.db");
  const setup = createMigratedConnection();
  let db: ReturnType<typeof createConnection> | undefined;
  try {
    const host = upsertHost(setup, noopNotifier, {
      name: "restore fixture host",
    });
    const { project } = createProject(setup, noopNotifier, {
      name: "restore fixture project",
      source: {
        hostId: host.id,
        path: "/tmp/restore-fixture",
        type: "local_path",
      },
    });
    const thread = createArchivedThread(setup, noopNotifier, {
      projectId: project.id,
      providerId: "restore-fixture",
    });
    const rows = Array.from({ length: rowCount }, (_, index) => ({
      createdAt: index + 1,
      data: JSON.stringify(
        index === 0
          ? { providerThreadId: "restore-fixture-provider" }
          : { message: "restore fixture history ".repeat(32) + index },
      ),
      environmentId: null,
      id: `restore-fixture-${index}`,
      itemId: null,
      itemKind: null,
      parentToolCallId: null,
      providerThreadId: index === 0 ? "restore-fixture-provider" : null,
      scopeKind: "thread" as const,
      sequence: index + 1,
      threadId: thread.id,
      turnId: null,
      type:
        index === 0 ? ("thread/identity" as const) : ("system/error" as const),
    }));
    for (let index = 0; index < rows.length; index += 100) {
      setup
        .insert(events)
        .values(rows.slice(index, index + 100))
        .run();
    }
    const storage = createColdStorageService({
      dataDir,
      databasePath,
      db: setup,
      logger: { warn: () => {} },
      notifyHistoryRewritten: () => {},
    });
    await storage.archiveThread(thread.id);
    const archive = setup
      .select()
      .from(coldThreadArchives)
      .where(eq(coldThreadArchives.threadId, thread.id))
      .get();
    if (archive === undefined) throw new Error("Archive descriptor missing.");
    const archivePath = join(dataDir, requireArchiveRelativePath(archive));
    const archiveBytes = await readFile(archivePath);
    const retainedRows = setup
      .select()
      .from(events)
      .where(eq(events.threadId, thread.id))
      .orderBy(events.sequence)
      .all();
    await writeFile(databasePath, setup.$client.serialize());
    setup.$client.close();
    db = createConnection(databasePath);
    return {
      archiveBytes,
      archivePath,
      createCoordinator: (now?: () => number) =>
        createColdStorageRestoreCoordinator({
          dataDir,
          databasePath,
          db: db!,
          logger: { warn: () => {} },
          notifyHistoryRewritten: () => {},
          ...(now === undefined ? {} : { now }),
          onRestored: () => {},
        }),
      dataDir,
      db,
      dispose: async () => {
        db?.$client.close();
        await rm(dataDir, { force: true, recursive: true });
      },
      retainedRows,
      rows,
      threadId: thread.id,
    };
  } catch (error) {
    db?.$client.close();
    setup.$client.close();
    await rm(dataDir, { force: true, recursive: true });
    throw error;
  }
}

async function stagingArtifacts(dataDir: string): Promise<string[]> {
  try {
    return await readdir(join(dataDir, ".cold-restore"));
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return [];
    throw error;
  }
}
