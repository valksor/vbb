import { setTimeout as sleep } from "node:timers/promises";
import {
  getThread,
  markThreadDeleted,
  markThreadStorageDeleted,
  readThreadRunState,
  type DbConnection,
} from "@bb/db";
import type { EnvironmentRow } from "@bb/db";
import { turnScope, type Thread } from "@bb/domain";
import { describe, expect, it, vi } from "vitest";
import {
  finalizeStoppedThread,
  reconcileDaemonReportedThreads,
  requestThreadStorageDeletion,
  requestThreadStopForCurrentState,
  settleThreadStopCommandResult,
  THREAD_STORAGE_DELETION_CONCURRENCY,
  stopThreadForCurrentState,
} from "../../src/services/threads/thread-lifecycle.js";
import { runThreadLifecycle } from "../../src/services/threads/lifecycle/finish.js";
import { HostOnlineRpcTimeoutError } from "../../src/ws/hub.js";
import { setPathPluginPreserver } from "../../src/services/plugins/path-plugin-preservation.js";
import {
  listQueuedThreadCommands,
  reportQueuedCommandError,
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedStoredEvent,
  seedThread,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";
import { runThreadPurges } from "../helpers/thread-purges.js";
import { listEvents } from "@bb/db/testing";

interface ActiveThreadStopFixture {
  environment: EnvironmentRow;
  thread: Thread;
}

interface SeedActiveThreadStopFixtureArgs {
  harness: TestAppHarness;
  value: number;
}

interface WaitForStopRpcIdleArgs {
  db: DbConnection;
  threadId: string;
}

function seedActiveThreadStopFixture(
  args: SeedActiveThreadStopFixtureArgs,
): ActiveThreadStopFixture {
  const { host } = seedHostSession(args.harness.deps, {
    id: `host-thread-stop-retry-${args.value}`,
  });
  const { project } = seedProjectWithSource(args.harness.deps, {
    hostId: host.id,
    path: `/tmp/thread-stop-retry-${args.value}`,
  });
  const environment = seedEnvironment(args.harness.deps, {
    hostId: host.id,
    projectId: project.id,
    path: `/tmp/thread-stop-retry-${args.value}`,
    status: "ready",
  });
  const thread = seedThread(args.harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    status: "active",
  });

  return { environment, thread };
}

function hasStopInFlight(db: DbConnection, threadId: string): boolean {
  return (readThreadRunState(db, threadId).stop?.sentAt ?? null) !== null;
}

async function waitForStopRpcIdle(args: WaitForStopRpcIdleArgs): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (!hasStopInFlight(args.db, args.threadId)) {
      return;
    }
    await sleep(10);
  }

  throw new Error("Timed out waiting for live thread stop RPC to settle");
}

describe("thread stop dispatch", () => {
  it("does not let an older stop acknowledgement settle a newer provider failure", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedActiveThreadStopFixture({
        harness,
        value: 92,
      });
      seedTurnStarted(harness.deps, {
        environmentId: environment.id,
        threadId: thread.id,
        turnId: "old-turn",
      });
      await runThreadLifecycle(harness.deps, thread.id, {
        type: "provider.failed",
        unstartedRequestId: null,
        now: 10,
      });
      const oldStop = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === thread.id,
      );
      const oldCommand = oldStop.command;
      if (oldCommand.type !== "thread.stop")
        throw new Error("Expected thread.stop");
      await reportQueuedCommandSuccess(harness, oldStop, {
        providerCheckpointId: null,
      });
      await runThreadLifecycle(harness.deps, thread.id, {
        type: "request.sent",
        request: {
          hostId: environment.hostId,
          kind: "new-turn",
          requestId: "req-new",
          syncTitle: false,
        },
        now: 11,
      });
      seedTurnStarted(harness.deps, {
        environmentId: environment.id,
        threadId: thread.id,
        turnId: "new-turn",
      });
      await runThreadLifecycle(harness.deps, thread.id, {
        type: "provider.failed",
        unstartedRequestId: null,
        now: 12,
      });
      const effects = harness.db.transaction((db) =>
        settleThreadStopCommandResult({
          command: oldCommand,
          deps: { ...harness.deps, db },
          execution: {
            id: oldStop.row.id,
            hostId: environment.hostId,
            createdAt: 12,
          },
          report: {
            type: "thread.stop",
            ok: true,
            executionId: oldStop.row.id,
            completedAt: 13,
            result: { providerCheckpointId: null },
          },
        }),
      );
      expect(effects.postCommitActions).toEqual([]);
      expect(getThread(harness.db, thread.id)?.status).toBe("stopping");
      expect(readThreadRunState(harness.db, thread.id).stop).toMatchObject({
        reason: "provider-error",
        ackedAt: null,
      });
    });
  });

  it("keeps a deleted thread tombstone until storage deletion succeeds", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedActiveThreadStopFixture({
        harness,
        value: 5,
      });
      markThreadDeleted(harness.db, harness.hub, { threadId: thread.id });

      requestThreadStorageDeletion(harness.deps, thread, environment);
      const failedDelete = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.storage.delete" &&
          command.threadId === thread.id,
      );
      expect(getThread(harness.db, thread.id)).toMatchObject({
        deletedAt: expect.any(Number),
        storageDeletedAt: null,
      });

      await reportQueuedCommandError(harness, failedDelete, {
        errorCode: "test_storage_delete_failure",
        errorMessage: "Test storage delete failure",
      });
      await sleep(10);
      expect(getThread(harness.db, thread.id)).toMatchObject({
        storageDeletedAt: null,
      });

      requestThreadStorageDeletion(harness.deps, thread, environment);
      const successfulDelete = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.storage.delete" &&
          command.threadId === thread.id,
      );
      await reportQueuedCommandSuccess(harness, successfulDelete, {
        providerCheckpointId: null,
      });
      await runThreadPurges(harness.deps);

      expect(getThread(harness.db, thread.id)).toBeNull();
    });
  });

  it("settles a deleted thread's open background tasks once its storage is deleted", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedActiveThreadStopFixture({
        harness,
        value: 8,
      });
      seedStoredEvent(harness.deps, {
        threadId: thread.id,
        environmentId: environment.id,
        sequence: 1,
        type: "item/started",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: "task:left-running",
        itemKind: "backgroundTask",
        data: {
          providerThreadId: "provider-thread-1",
          item: {
            type: "backgroundTask",
            id: "task:left-running",
            taskType: "local_bash",
            description: "Watch tests",
            status: "pending",
            taskStatus: "running",
            skipTranscript: false,
            foreground: false,
          },
        },
      });
      markThreadDeleted(harness.db, harness.hub, { threadId: thread.id });

      requestThreadStorageDeletion(harness.deps, thread, environment);
      const deletion = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.storage.delete" &&
          command.threadId === thread.id,
      );
      await reportQueuedCommandSuccess(harness, deletion, {
        providerCheckpointId: null,
      });

      const completions = listEvents(harness.db, {
        threadId: thread.id,
      }).filter((event) => event.type === "item/backgroundTask/completed");
      expect(completions).toHaveLength(1);
      expect(JSON.parse(completions[0]!.data)).toMatchObject({
        item: { status: "interrupted", taskStatus: "stopped" },
      });
    });
  });

  it("does not resend storage deletion on reconnect once the storage is gone", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread: cleaned } = seedActiveThreadStopFixture({
        harness,
        value: 60,
      });
      const pending = seedThread(harness.deps, {
        projectId: cleaned.projectId,
        environmentId: environment.id,
        status: "idle",
      });
      markThreadDeleted(harness.db, harness.hub, { threadId: cleaned.id });
      markThreadDeleted(harness.db, harness.hub, { threadId: pending.id });
      markThreadStorageDeleted(harness.db, { threadId: cleaned.id });

      await reconcileDaemonReportedThreads(harness.deps, {
        hostId: environment.hostId,
        activeThreadIds: [],
        undeliveredEventThreadIds: [],
        sameDaemonInstance: false,
        turnCommandThreadIds: [],
      });

      const retry = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.storage.delete" &&
          command.threadId === pending.id,
      );
      expect(
        listQueuedThreadCommands(harness, "thread.storage.delete", cleaned.id),
      ).toEqual([]);
      await reportQueuedCommandSuccess(harness, retry, {
        providerCheckpointId: null,
      });
    });
  });

  it("caps storage deletions in flight when many threads are deleted at once", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread: first } = seedActiveThreadStopFixture({
        harness,
        value: 50,
      });
      const deleted = [
        first,
        ...Array.from({ length: THREAD_STORAGE_DELETION_CONCURRENCY + 2 }, () =>
          seedThread(harness.deps, {
            projectId: first.projectId,
            environmentId: environment.id,
            status: "active",
          }),
        ),
      ];
      for (const thread of deleted) {
        markThreadDeleted(harness.db, harness.hub, { threadId: thread.id });
        requestThreadStorageDeletion(harness.deps, thread, environment);
      }
      const queuedDeletes = () =>
        deleted.flatMap((thread) =>
          listQueuedThreadCommands(harness, "thread.storage.delete", thread.id),
        );

      await vi.waitFor(() =>
        expect(queuedDeletes()).toHaveLength(
          THREAD_STORAGE_DELETION_CONCURRENCY,
        ),
      );
      await sleep(20);
      expect(queuedDeletes()).toHaveLength(THREAD_STORAGE_DELETION_CONCURRENCY);

      const firstQueued = await waitForQueuedCommand(
        harness,
        ({ command }) => command.type === "thread.storage.delete",
      );
      await reportQueuedCommandSuccess(harness, firstQueued, {
        providerCheckpointId: null,
      });
      await vi.waitFor(() =>
        expect(queuedDeletes()).toHaveLength(
          THREAD_STORAGE_DELETION_CONCURRENCY,
        ),
      );
      for (let settled = 1; settled < deleted.length; settled += 1) {
        const next = await waitForQueuedCommand(
          harness,
          ({ command }) => command.type === "thread.storage.delete",
        );
        await reportQueuedCommandSuccess(harness, next, {
          providerCheckpointId: null,
        });
      }
      await vi.waitFor(() =>
        expect(
          deleted.filter(
            (thread) => getThread(harness.db, thread.id)?.storageDeletedAt,
          ),
        ).toHaveLength(deleted.length),
      );
    });
  });

  it("copies plugins out of thread storage before deleting it and keeps storage when that fails", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedActiveThreadStopFixture({
        harness,
        value: 7,
      });
      markThreadDeleted(harness.db, harness.hub, { threadId: thread.id });
      const preserved: string[] = [];
      setPathPluginPreserver(harness.db, async (directory) => {
        preserved.push(directory);
        throw new Error("disk full");
      });

      requestThreadStorageDeletion(harness.deps, thread, environment);
      await vi.waitFor(() => expect(preserved).toHaveLength(1));
      await sleep(10);

      expect(preserved).toEqual([
        `/tmp/bb-host-data/host-thread-stop-retry-7/thread-storage/${thread.id}`,
      ]);
      expect(
        listQueuedThreadCommands(harness, "thread.storage.delete", thread.id),
      ).toHaveLength(0);

      setPathPluginPreserver(harness.db, async (directory) => {
        preserved.push(directory);
      });
      requestThreadStorageDeletion(harness.deps, thread, environment);
      await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.storage.delete" &&
          command.threadId === thread.id,
      );
      expect(preserved).toHaveLength(2);
    });
  });

  it("keeps attached storage pending when its environment is unavailable", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedActiveThreadStopFixture({ harness, value: 6 });
      markThreadDeleted(harness.db, harness.hub, { threadId: thread.id });

      requestThreadStorageDeletion(harness.deps, thread, null);

      expect(getThread(harness.db, thread.id)).toMatchObject({
        deletedAt: expect.any(Number),
        storageDeletedAt: null,
      });
      expect(
        listQueuedThreadCommands(harness, "thread.storage.delete", thread.id),
      ).toHaveLength(0);
    });
  });

  it("does not re-dispatch the stop after a live stop RPC failure", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedActiveThreadStopFixture({
        harness,
        value: 1,
      });

      requestThreadStopForCurrentState(harness.deps, thread);

      const stopCommand = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === thread.id,
      );
      expect(hasStopInFlight(harness.db, thread.id)).toBe(true);
      expect(getThread(harness.db, thread.id)).toMatchObject({
        status: "stopping",
      });

      await reportQueuedCommandError(harness, stopCommand, {
        errorCode: "test_thread_stop_failure",
        errorMessage: "Test live stop failure",
      });
      await waitForStopRpcIdle({ db: harness.db, threadId: thread.id });

      expect(hasStopInFlight(harness.db, thread.id)).toBe(false);
      expect(getThread(harness.db, thread.id)).toMatchObject({
        status: "stopping",
      });
      expect(
        listQueuedThreadCommands(harness, "thread.stop", thread.id),
      ).toHaveLength(0);
    });
  });

  it("settles a stopped thread when the host reports no runtime exists", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedActiveThreadStopFixture({
        harness,
        value: 4,
      });

      requestThreadStopForCurrentState(harness.deps, thread);

      const stopCommand = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === thread.id,
      );
      expect(getThread(harness.db, thread.id)).toMatchObject({
        status: "stopping",
      });

      await reportQueuedCommandError(harness, stopCommand, {
        errorCode: "unknown_environment",
        errorMessage: "No runtime exists for environment env_missing_runtime",
      });
      await waitForStopRpcIdle({ db: harness.db, threadId: thread.id });

      expect(getThread(harness.db, thread.id)).toMatchObject({
        status: "idle",
      });
      const threadEvents = listEvents(harness.db, { threadId: thread.id });
      expect(
        threadEvents.filter(
          (event) => event.type === "system/thread/interrupted",
        ),
      ).toHaveLength(1);
      expect(
        threadEvents.filter((event) => event.type === "turn/completed"),
      ).toHaveLength(0);
    });
  });

  it("settles a thread whose host never answers the stop", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedActiveThreadStopFixture({
        harness,
        value: 7,
      });
      seedTurnStarted(harness.deps, {
        environmentId: environment.id,
        threadId: thread.id,
        turnId: "turn-stop-unanswered",
      });
      const rpc = vi
        .spyOn(harness.hub, "requestHostOnlineRpc")
        .mockRejectedValue(new HostOnlineRpcTimeoutError());

      await stopThreadForCurrentState(harness.deps, thread, environment);

      expect(getThread(harness.db, thread.id)).toMatchObject({
        status: "idle",
      });
      expect(rpc).toHaveBeenCalledOnce();
      const threadEvents = listEvents(harness.db, { threadId: thread.id });
      expect(
        threadEvents.filter(
          (event) => event.type === "system/thread/interrupted",
        ),
      ).toHaveLength(1);
      expect(
        threadEvents.filter((event) => event.type === "turn/completed"),
      ).toHaveLength(1);
    });
  });

  it("treats a second stop completion as a no-op after the stop already settled", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedActiveThreadStopFixture({
        harness,
        value: 3,
      });
      seedTurnStarted(harness.deps, {
        environmentId: environment.id,
        threadId: thread.id,
        turnId: "turn-stop-settles-twice",
      });

      requestThreadStopForCurrentState(harness.deps, thread);
      const stopCommand = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === thread.id,
      );
      await reportQueuedCommandSuccess(harness, stopCommand, {
        providerCheckpointId: "pi-entry-at-stop",
      });
      const settled = getThread(harness.db, thread.id);
      expect(settled).toMatchObject({
        status: "idle",
      });

      finalizeStoppedThread(harness.deps, {
        fence: true,
        threadId: thread.id,
      });

      expect(getThread(harness.db, thread.id)).toEqual(settled);
      const threadEvents = listEvents(harness.db, { threadId: thread.id });
      expect(
        threadEvents.filter((event) => event.type === "turn/completed"),
      ).toHaveLength(1);
      const completion = threadEvents.find(
        (event) => event.type === "turn/completed",
      );
      expect(completion).toBeDefined();
      expect(JSON.parse(completion?.data ?? "{}")).toMatchObject({
        providerCheckpointId: "pi-entry-at-stop",
        status: "interrupted",
      });
      expect(
        threadEvents.filter(
          (event) => event.type === "system/thread/interrupted",
        ),
      ).toHaveLength(1);
    });
  });

  it("does not queue duplicate stop commands while a stop RPC is in flight", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedActiveThreadStopFixture({
        harness,
        value: 2,
      });

      requestThreadStopForCurrentState(harness.deps, thread);

      const firstStopCommand = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === thread.id,
      );
      expect(hasStopInFlight(harness.db, thread.id)).toBe(true);

      requestThreadStopForCurrentState(harness.deps, thread);

      expect(
        listQueuedThreadCommands(harness, "thread.stop", thread.id),
      ).toHaveLength(1);

      await reportQueuedCommandSuccess(harness, firstStopCommand, {
        providerCheckpointId: null,
      });
      await waitForStopRpcIdle({ db: harness.db, threadId: thread.id });
    });
  });
});
