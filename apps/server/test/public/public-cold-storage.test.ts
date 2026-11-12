import {
  createProject,
  events,
  noopNotifier,
  projectAttachmentBackfills,
  threads,
  upsertHost,
} from "@bb/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getColdStorageStatus } from "../../src/services/threads/cold-storage-moves.fork.js";
import { createArchivedThread } from "../helpers/archived-thread.js";
import { readJson } from "../helpers/json.js";
import { withTestHarness } from "../helpers/test-app.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function patch(body: unknown): RequestInit {
  return {
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json" },
    method: "PATCH",
  };
}

describe("cold storage routes", () => {
  it("reads and updates the settings through the route", async () => {
    await withTestHarness(async (harness) => {
      const initial = await harness.app.request("/api/v1/cold-storage/settings");
      expect(await readJson(initial)).toEqual({
        enabled: false,
        moveAfterDays: 7,
      });
      const enabled = await harness.app.request(
        "/api/v1/cold-storage/settings",
        patch({ enabled: true }),
      );
      expect(enabled.status).toBe(200);
      expect(await readJson(enabled)).toEqual({
        enabled: true,
        moveAfterDays: 7,
      });
      const never = await harness.app.request(
        "/api/v1/cold-storage/settings",
        patch({ moveAfterDays: null }),
      );
      expect(await readJson(never)).toEqual({
        enabled: true,
        moveAfterDays: null,
      });
      const reread = await harness.app.request("/api/v1/cold-storage/settings");
      expect(await readJson(reread)).toEqual({
        enabled: true,
        moveAfterDays: null,
      });
    });
  });

  const rejected: { body: unknown; name: string }[] = [
    { body: {}, name: "an empty update" },
    { body: { moveAfterDays: 0 }, name: "zero days" },
    { body: { moveAfterDays: -3 }, name: "negative days" },
    { body: { moveAfterDays: 3651 }, name: "more than 3650 days" },
    { body: { moveAfterDays: 1.5 }, name: "fractional days" },
    { body: { moveAfterDays: "7" }, name: "days as text" },
    { body: { enabled: "yes" }, name: "enabled as text" },
    { body: { enabled: true, unknown: 1 }, name: "an unknown key" },
    { body: "{not json", name: "malformed JSON" },
  ];

  it.each(rejected)("rejects $name and keeps the stored settings", async ({ body }) => {
    await withTestHarness(async (harness) => {
      const response = await harness.app.request(
        "/api/v1/cold-storage/settings",
        patch(body),
      );
      expect(response.status).toBe(400);
      const after = await harness.app.request("/api/v1/cold-storage/settings");
      expect(await readJson(after)).toEqual({
        enabled: false,
        moveAfterDays: 7,
      });
    });
  });

  it("serves the same status the service computes", async () => {
    await withTestHarness(async (harness) => {
      const host = upsertHost(harness.db, noopNotifier, { name: "route host" });
      const { project } = createProject(harness.db, noopNotifier, {
        name: "route storage",
        source: { hostId: host.id, path: "/tmp/route", type: "local_path" },
      });
      harness.db
        .insert(projectAttachmentBackfills)
        .values({
          attemptedAt: 0,
          inputCursor: 0,
          inputId: "",
          inputSequence: 0,
          phase: "done",
          projectId: project.id,
          threadCursor: "",
        })
        .run();
      const thread = createArchivedThread(harness.db, noopNotifier, {
        projectId: project.id,
        providerId: "provider",
      });
      harness.db
        .update(threads)
        .set({ archivedAt: Date.now() - 9 * DAY_MS })
        .where(eq(threads.id, thread.id))
        .run();
      harness.db
        .insert(events)
        .values({
          createdAt: 1,
          data: JSON.stringify({ message: "history" }),
          environmentId: null,
          id: `${thread.id}-1`,
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: null,
          scopeKind: "thread",
          sequence: 1,
          threadId: thread.id,
          turnId: null,
          type: "system/error",
        })
        .run();
      const response = await harness.app.request("/api/v1/cold-storage/status");
      expect(response.status).toBe(200);
      const body = await readJson(response);
      expect(body).toMatchObject({
        coldThreadCount: 0,
        eligibleCount: 1,
        enabled: false,
        lastFailure: null,
        moveAfterDays: 7,
        pendingMoveCount: 0,
      });
      const direct = await getColdStorageStatus(harness.deps);
      expect(body).toEqual(direct);
    });
  });

  it("answers a history restore retry for a hot thread and rejects an unknown thread", async () => {
    await withTestHarness(async (harness) => {
      const host = upsertHost(harness.db, noopNotifier, { name: "retry host" });
      const { project } = createProject(harness.db, noopNotifier, {
        name: "retry storage",
        source: { hostId: host.id, path: "/tmp/retry", type: "local_path" },
      });
      const thread = createArchivedThread(harness.db, noopNotifier, {
        projectId: project.id,
        providerId: "provider",
      });
      const ready = await harness.app.request(
        `/api/v1/threads/${thread.id}/history/restore`,
        { method: "POST" },
      );
      expect(ready.status).toBe(200);
      expect(await readJson(ready)).toEqual({ state: "ready" });
      const missing = await harness.app.request(
        "/api/v1/threads/thr_missing/history/restore",
        { method: "POST" },
      );
      expect(missing.status).toBe(404);
    });
  });
});
