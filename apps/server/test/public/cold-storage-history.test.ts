import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { coldThreadArchives } from "@bb/db";
import { threadEventRowSchema, threadScope } from "@bb/domain";
import { apiErrorSchema } from "@bb/server-contract";
import { listThreadEventRows } from "../../src/services/threads/thread-data.js";
import { readJson } from "../helpers/json.js";
import { seedEvent, seedThreadFixture } from "../helpers/seed.js";
import { createTestAppHarness } from "../helpers/test-app.js";
import { requireArchiveRelativePath } from "../helpers/cold-archive-path.js";
import { markThreadArchived } from "../helpers/archived-thread.js";

describe("cold thread history routes", () => {
  it("returns retryable progress before restoring complete event history", async () => {
    const harness = await createTestAppHarness({ fileBackedDb: true });
    try {
      const { environment, thread } = seedThreadFixture(harness);
      markThreadArchived(harness.db, thread.id);
      seedEvent(harness.deps, {
        data: { message: "first archived event" },
        environmentId: environment.id,
        scope: threadScope(),
        sequence: 1,
        threadId: thread.id,
        type: "system/error",
      });
      seedEvent(harness.deps, {
        data: { message: "second archived event" },
        environmentId: environment.id,
        scope: threadScope(),
        sequence: 2,
        threadId: thread.id,
        type: "system/error",
      });
      const baseline = listThreadEventRows(harness.db, { threadId: thread.id });
      await harness.deps.coldStorage.archiveThread(thread.id);

      const pending = await harness.app.request(
        `/api/v1/threads/${thread.id}/events`,
      );

      expect(pending.status).toBe(503);
      expect(apiErrorSchema.parse(await readJson(pending))).toMatchObject({
        code: "restore_in_progress",
        details: { state: "restoring", threadId: thread.id },
        message:
          "Thread history restoration is in progress; retry this request.",
        retryable: true,
      });
      await expect(
        harness.deps.coldStorage.waitForHistory(thread.id),
      ).resolves.toEqual({ state: "ready" });

      const restored = await harness.app.request(
        `/api/v1/threads/${thread.id}/events`,
      );

      expect(restored.status).toBe(200);
      expect(
        threadEventRowSchema.array().parse(await readJson(restored)),
      ).toEqual(baseline);
    } finally {
      await harness.cleanup();
    }
  }, 30_000);

  it("returns the same retryable error shape after restoration fails", async () => {
    const harness = await createTestAppHarness({ fileBackedDb: true });
    try {
      const { environment, thread } = seedThreadFixture(harness);
      markThreadArchived(harness.db, thread.id);
      seedEvent(harness.deps, {
        data: { message: "corrupt archived event" },
        environmentId: environment.id,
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
      if (archive === undefined)
        throw new Error("Cold archive was not stored.");
      await import("node:fs/promises").then(({ writeFile }) =>
        writeFile(
          `${harness.config.dataDir}/${requireArchiveRelativePath(archive)}`,
          "corrupt",
        ),
      );

      const pending = await harness.app.request(
        `/api/v1/threads/${thread.id}/events`,
      );

      expect(pending.status).toBe(503);
      const failure = await harness.deps.coldStorage.waitForHistory(thread.id);
      expect(failure).toMatchObject({ state: "failed" });
      if (failure.state !== "failed")
        throw new Error("Cold history restoration did not fail.");
      const failed = await harness.app.request(
        `/api/v1/threads/${thread.id}/events`,
      );
      expect(failed.status).toBe(409);
      expect(apiErrorSchema.parse(await readJson(failed))).toMatchObject({
        code: "history_unavailable",
        details: {
          category: "unverified_history",
          state: "failed",
          threadId: thread.id,
        },
        message:
          "The stored history could not be verified. The archive is kept.",
        retryable: false,
      });
      const kept = harness.db
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, thread.id))
        .get();
      expect(kept).toMatchObject({
        lastFailure: "unverified_history",
        lastFailureKind: "permanent",
        state: "failed",
      });
      expect(
        existsSync(
          `${harness.config.dataDir}/${requireArchiveRelativePath(archive)}`,
        ),
      ).toBe(true);
    } finally {
      await harness.cleanup();
    }
  }, 30_000);

  it("never exposes host paths or raw error text from a failed restore", async () => {
    const harness = await createTestAppHarness({ fileBackedDb: true });
    try {
      const { environment, thread } = seedThreadFixture(harness);
      markThreadArchived(harness.db, thread.id);
      seedEvent(harness.deps, {
        data: { message: "archived event" },
        environmentId: environment.id,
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
      if (archive === undefined)
        throw new Error("Cold archive was not stored.");
      await rm(
        `${harness.config.dataDir}/${requireArchiveRelativePath(archive)}`,
      );

      await harness.app.request(`/api/v1/threads/${thread.id}/events`);
      await harness.deps.coldStorage.waitForHistory(thread.id);
      const failed = await harness.app.request(
        `/api/v1/threads/${thread.id}/events`,
      );

      expect(failed.status).toBe(409);
      const text = JSON.stringify(await readJson(failed));
      expect(text).not.toContain(harness.config.dataDir);
      expect(text).not.toContain("ENOENT");
      expect(
        harness.db
          .select({ lastFailure: coldThreadArchives.lastFailure })
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, thread.id))
          .get(),
      ).toEqual({ lastFailure: "archive_missing" });
    } finally {
      await harness.cleanup();
    }
  }, 30_000);

  it("restores a cold thread before regenerating its title", async () => {
    const harness = await createTestAppHarness({ fileBackedDb: true });
    try {
      const { environment, thread } = seedThreadFixture(harness);
      markThreadArchived(harness.db, thread.id);
      seedEvent(harness.deps, {
        data: { message: "archived event" },
        environmentId: environment.id,
        scope: threadScope(),
        sequence: 1,
        threadId: thread.id,
        type: "system/error",
      });
      await harness.deps.coldStorage.archiveThread(thread.id);

      const pending = await harness.app.request(
        `/api/v1/threads/${thread.id}/title/regenerate`,
        { method: "POST" },
      );

      expect(pending.status).toBe(503);
      expect(apiErrorSchema.parse(await readJson(pending))).toMatchObject({
        code: "restore_in_progress",
        retryable: true,
      });
      await expect(
        harness.deps.coldStorage.waitForHistory(thread.id),
      ).resolves.toEqual({ state: "ready" });
    } finally {
      await harness.cleanup();
    }
  }, 30_000);

  it("aborts an active cold move before and after it unarchives a thread", async () => {
    const harness = await createTestAppHarness({ fileBackedDb: true });
    try {
      const { thread } = seedThreadFixture(harness);
      markThreadArchived(harness.db, thread.id);
      const yielded: string[] = [];
      const original = harness.deps.coldStorage.yieldMoveToAppend;
      harness.deps.coldStorage.yieldMoveToAppend = (threadId) => {
        yielded.push(threadId);
        original(threadId);
      };

      const response = await harness.app.request(
        `/api/v1/threads/${thread.id}/unarchive`,
        { method: "POST" },
      );

      expect(response.status).toBe(200);
      expect(yielded).toEqual([thread.id, thread.id]);
    } finally {
      await harness.cleanup();
    }
  }, 30_000);
});
