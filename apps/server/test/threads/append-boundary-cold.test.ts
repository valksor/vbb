import {
  appendStoredThreadEventsInTransaction,
  coldThreadArchives,
  getThread,
  threads,
} from "@bb/db";
import { listEvents } from "@bb/db/testing";
import { threadScope, turnScope } from "@bb/domain";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { interruptEnvironmentProvisioningForHost } from "../../src/services/environments/environment-engine.js";
import { editThreadMessage } from "../../src/services/threads/thread-edit-message.js";
import { interruptActiveThreadsForHost } from "../../src/services/threads/thread-lifecycle.js";
import { markThreadArchived } from "../helpers/archived-thread.js";
import { readJson } from "../helpers/json.js";
import {
  seedEnvironment,
  seedEvent,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

function seedSettledEvents(
  harness: TestAppHarness,
  args: { environmentId: string; threadId: string },
): void {
  for (let sequence = 1; sequence <= 3; sequence += 1) {
    seedEvent(harness.deps, {
      data: { message: `baseline ${sequence}` },
      environmentId: args.environmentId,
      scope: threadScope(),
      sequence,
      threadId: args.threadId,
      type: "system/error",
    });
  }
}

async function moveCold(
  harness: TestAppHarness,
  threadId: string,
): Promise<void> {
  markThreadArchived(harness.db, threadId);
  await expect(
    harness.deps.coldStorage.archiveThread(threadId),
  ).resolves.toMatchObject({ status: "moved" });
}

function archiveState(harness: TestAppHarness, threadId: string) {
  return harness.db
    .select({ state: coldThreadArchives.state })
    .from(coldThreadArchives)
    .where(eq(coldThreadArchives.threadId, threadId))
    .get()?.state;
}

function seedColdScene(harness: TestAppHarness) {
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: "/tmp/append-boundary-cold",
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    path: "/tmp/append-boundary-cold",
    projectId: project.id,
  });
  return { environment, host, project };
}

describe("append boundaries on cold history", () => {
  it("rejects a message edit on a cold thread with the typed restore error and then edits nothing", async () => {
    await withTestHarness({ fileBackedDb: true }, async (harness) => {
      const { environment, project } = seedColdScene(harness);
      const thread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
      });
      seedSettledEvents(harness, {
        environmentId: environment.id,
        threadId: thread.id,
      });
      const baseline = listEvents(harness.db, { threadId: thread.id });
      await moveCold(harness, thread.id);

      await expect(
        editThreadMessage(harness.deps, {
          environment,
          payload: {
            input: [{ type: "text", text: "Replacement", mentions: [] }],
            operationId: "edit-op-cold",
          },
          thread,
        }),
      ).rejects.toMatchObject({
        body: { code: "restore_in_progress", retryable: true },
        status: 503,
      });

      expect(archiveState(harness, thread.id)).toBe("restoring");
      await expect(
        harness.deps.coldStorage.waitForHistory(thread.id),
      ).resolves.toEqual({ state: "ready" });
      expect(listEvents(harness.db, { threadId: thread.id })).toEqual(baseline);
    });
  }, 30_000);

  it("interrupts a batch's hot threads and leaves a cold thread for its restore", async () => {
    await withTestHarness({ fileBackedDb: true }, async (harness) => {
      const { environment, host, project } = seedColdScene(harness);
      const hotThread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
        status: "active",
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        permissionMode: "full",
        providerThreadId: "provider-hot",
        threadId: hotThread.id,
      });
      seedTurnStarted(harness.deps, {
        environmentId: environment.id,
        providerThreadId: "provider-hot",
        sequence: 3,
        threadId: hotThread.id,
        turnId: "turn-hot",
      });
      const coldThread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
      });
      seedSettledEvents(harness, {
        environmentId: environment.id,
        threadId: coldThread.id,
      });
      const baseline = listEvents(harness.db, { threadId: coldThread.id });
      await moveCold(harness, coldThread.id);
      harness.db
        .update(threads)
        .set({ status: "active" })
        .where(eq(threads.id, coldThread.id))
        .run();

      const result = interruptActiveThreadsForHost(harness.deps, {
        hostId: host.id,
        includeStopping: false,
        reason: "host-daemon-restarted",
        resumingThreadIds: new Set(),
      });

      expect(result.threads.map((entry) => entry.threadId)).toEqual([
        hotThread.id,
      ]);
      expect(
        listEvents(harness.db, { threadId: hotThread.id }).map(
          (event) => event.type,
        ),
      ).toContain("system/thread/interrupted");
      expect(listEvents(harness.db, { threadId: coldThread.id })).toEqual([]);
      expect(archiveState(harness, coldThread.id)).toBe("restoring");

      await expect(
        harness.deps.coldStorage.waitForHistory(coldThread.id),
      ).resolves.toEqual({ state: "ready" });
      expect(listEvents(harness.db, { threadId: coldThread.id })).toEqual(
        baseline,
      );
    });
  }, 30_000);

  it("fails an environment's hot threads and skips a cold archived thread bound to it", async () => {
    await withTestHarness({ fileBackedDb: true }, async (harness) => {
      const { host, project } = seedColdScene(harness);
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        status: "provisioning",
      });
      const hotThread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
        status: "starting",
      });
      const coldThread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
      });
      seedSettledEvents(harness, {
        environmentId: environment.id,
        threadId: coldThread.id,
      });
      const baseline = listEvents(harness.db, { threadId: coldThread.id });
      await moveCold(harness, coldThread.id);

      interruptEnvironmentProvisioningForHost(harness.deps, {
        hostId: host.id,
        reason: "Host disconnected during setup",
      });

      expect(
        listEvents(harness.db, { threadId: hotThread.id }).map(
          (event) => event.type,
        ),
      ).toContain("system/error");
      expect(getThread(harness.db, hotThread.id)?.status).toBe("error");
      expect(listEvents(harness.db, { threadId: coldThread.id })).toEqual([]);
      expect(archiveState(harness, coldThread.id)).toBe("restoring");

      await expect(
        harness.deps.coldStorage.waitForHistory(coldThread.id),
      ).resolves.toEqual({ state: "ready" });
      expect(listEvents(harness.db, { threadId: coldThread.id })).toEqual(
        baseline,
      );
    });
  }, 30_000);

  it("starts no restore for a cold thread when the provisioning failure transaction rolls back", async () => {
    await withTestHarness({ fileBackedDb: true }, async (harness) => {
      const { host, project } = seedColdScene(harness);
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        status: "provisioning",
      });
      const hotThread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
        status: "starting",
      });
      const coldThread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
      });
      seedSettledEvents(harness, {
        environmentId: environment.id,
        threadId: coldThread.id,
      });
      await moveCold(harness, coldThread.id);
      const notify = vi
        .spyOn(harness.deps.hub, "notifyEnvironment")
        .mockImplementation(() => {
          throw new Error("outer transaction fails");
        });

      expect(() =>
        interruptEnvironmentProvisioningForHost(harness.deps, {
          hostId: host.id,
          reason: "Host disconnected during setup",
        }),
      ).toThrow("outer transaction fails");
      notify.mockRestore();

      expect(harness.deps.coldStorage.inspect(coldThread.id)).toEqual({
        state: "cold",
        threadId: coldThread.id,
      });
      expect(
        harness.db
          .select()
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, coldThread.id))
          .get(),
      ).toMatchObject({
        lastFailure: null,
        lastFailureKind: null,
        state: "cold",
      });
      expect(getThread(harness.db, hotThread.id)?.status).toBe("starting");
    });
  }, 30_000);

  it("answers an in-transaction append that reaches a cold thread with the typed 503 for each archive state", async () => {
    await withTestHarness({ fileBackedDb: true }, async (harness) => {
      const { environment, project } = seedColdScene(harness);
      const thread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
      });
      seedSettledEvents(harness, {
        environmentId: environment.id,
        threadId: thread.id,
      });
      await moveCold(harness, thread.id);
      harness.app.post("/__test/append-in-transaction", () => {
        harness.db.transaction(
          (tx) =>
            appendStoredThreadEventsInTransaction(tx, [
              {
                data: { message: "never stored" },
                scope: threadScope(),
                threadId: thread.id,
                type: "system/error",
              },
            ]),
          { behavior: "immediate" },
        );
        return new Response(null, { status: 204 });
      });
      const append = () =>
        harness.app.request("/__test/append-in-transaction", {
          method: "POST",
        });

      const cold = await append();

      expect(cold.status).toBe(503);
      await expect(readJson(cold)).resolves.toEqual({
        code: "history_not_loaded",
        details: { state: "cold", threadId: thread.id },
        message: "The thread's history is not loaded; retry this request.",
        retryable: true,
      });

      harness.db
        .update(coldThreadArchives)
        .set({
          lastFailure: "archive_missing",
          lastFailureKind: "permanent",
          nextRetryAt: null,
          state: "failed",
        })
        .where(eq(coldThreadArchives.threadId, thread.id))
        .run();
      const failed = await append();

      expect(failed.status).toBe(409);
      await expect(readJson(failed)).resolves.toEqual({
        code: "history_unavailable",
        details: {
          category: "archive_missing",
          state: "failed",
          threadId: thread.id,
        },
        message:
          "The stored history file is missing and the history cannot be restored.",
        retryable: false,
      });
      expect(listEvents(harness.db, { threadId: thread.id })).toEqual([]);
    });
  }, 30_000);

  it("restores a cold source before a fork copies its history instead of forking a partial one", async () => {
    await withTestHarness({ fileBackedDb: true }, async (harness) => {
      const { environment, project } = seedColdScene(harness);
      const sourceThread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        permissionMode: "full",
        providerThreadId: "provider-fork-cold",
        threadId: sourceThread.id,
      });
      const base = {
        environmentId: environment.id,
        providerThreadId: "provider-fork-cold",
        threadId: sourceThread.id,
      };
      seedTurnStarted(harness.deps, { ...base, sequence: 3, turnId: "turn-1" });
      seedEvent(harness.deps, {
        ...base,
        data: {
          providerThreadId: "provider-fork-cold",
          item: { id: "msg-1", text: "ok", type: "agentMessage" },
        },
        scope: turnScope("turn-1"),
        sequence: 4,
        type: "item/completed",
      });
      seedEvent(harness.deps, {
        ...base,
        data: {
          providerCheckpointId: "checkpoint-1",
          providerThreadId: "provider-fork-cold",
          status: "completed",
        },
        scope: turnScope("turn-1"),
        sequence: 5,
        type: "turn/completed",
      });
      await moveCold(harness, sourceThread.id);
      harness.db
        .update(threads)
        .set({ archivedAt: null })
        .where(eq(threads.id, sourceThread.id))
        .run();
      const postFork = () =>
        harness.app.request("/api/v1/threads/fork", {
          body: JSON.stringify({ sourceThreadId: sourceThread.id }),
          headers: { "content-type": "application/json" },
          method: "POST",
        });

      const rejected = await postFork();

      expect(rejected.status).toBe(503);
      await expect(readJson(rejected)).resolves.toMatchObject({
        code: "restore_in_progress",
        retryable: true,
      });
      expect(archiveState(harness, sourceThread.id)).toBe("restoring");
      await expect(
        harness.deps.coldStorage.waitForHistory(sourceThread.id),
      ).resolves.toEqual({ state: "ready" });

      const created = await postFork();

      expect(created.status).toBe(201);
      const fork = (await readJson(created)) as { id: string };
      const forkTypes = listEvents(harness.db, { threadId: fork.id }).map(
        (event) => event.type,
      );
      expect(forkTypes).toEqual(
        expect.arrayContaining([
          "turn/started",
          "item/completed",
          "turn/completed",
        ]),
      );
    });
  }, 30_000);
});
