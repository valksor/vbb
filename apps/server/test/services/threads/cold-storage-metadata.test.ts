import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  coldThreadArchives,
  createConnection,
  createProject,
  events,
  getLastStoredTurnRequestEvent,
  listLatestThreadStateEventRowsByThreadIds,
  noopNotifier,
  upsertHost,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import {
  LEGACY_CODEX_GOAL_EXTENSION_KIND,
  THREAD_PROVIDER_COMMANDS_STATE_KIND,
  THREAD_SESSION_OPTION_SELECTIONS_STATE_KIND,
  THREAD_SESSION_OPTIONS_STATE_KIND,
} from "@bb/domain";
import { eq } from "drizzle-orm";
import { createColdStorageService } from "../../../src/services/threads/cold-storage.js";
import { resolvePendingThreadSessionOptions } from "../../../src/services/threads/thread-session-options.js";
import { createArchivedThread } from "../../helpers/archived-thread.js";

function row(
  threadId: string,
  sequence: number,
  type: (typeof events.$inferInsert)["type"],
  data: object,
) {
  return {
    createdAt: sequence,
    data: JSON.stringify(data),
    environmentId: null,
    id: `metadata-${sequence}`,
    itemId: null,
    itemKind: null,
    parentToolCallId: null,
    providerThreadId: null,
    scopeKind: "thread" as const,
    sequence,
    threadId,
    turnId: null,
    type,
  };
}

function extensionState(
  threadId: string,
  sequence: number,
  kind: string,
  payload: unknown,
) {
  return row(threadId, sequence, "thread/extensionState/updated", {
    kind,
    payload,
    providerThreadId: "metadata-provider",
  });
}

describe("metadata reads on a cold thread", () => {
  it("returns the same values before and after the history moves", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-cold-metadata-"));
    const databasePath = join(dataDir, "bb.db");
    const template = createMigratedConnection();
    await writeFile(databasePath, template.$client.serialize());
    template.$client.close();
    const db = createConnection(databasePath);
    try {
      const host = upsertHost(db, noopNotifier, { name: "metadata host" });
      const { project } = createProject(db, noopNotifier, {
        name: "metadata storage",
        source: { hostId: host.id, path: "/tmp/metadata", type: "local_path" },
      });
      const thread = createArchivedThread(db, noopNotifier, {
        projectId: project.id,
        providerId: "provider",
      });
      db.insert(events)
        .values([
          row(thread.id, 1, "thread/identity", {
            providerThreadId: "metadata-provider",
          }),
          extensionState(
            thread.id,
            2,
            THREAD_SESSION_OPTION_SELECTIONS_STATE_KIND,
            {
              selections: { model: "fast" },
            },
          ),
          extensionState(thread.id, 3, THREAD_SESSION_OPTIONS_STATE_KIND, {
            options: [],
          }),
          extensionState(thread.id, 4, THREAD_PROVIDER_COMMANDS_STATE_KIND, {
            commands: [{ description: "run", name: "go" }],
          }),
          extensionState(thread.id, 5, LEGACY_CODEX_GOAL_EXTENSION_KIND, {
            objective: "goal",
          }),
          row(thread.id, 6, "client/turn/start", {
            input: [{ text: "hello", type: "text" }],
          }),
          row(thread.id, 7, "system/error", { message: "heavy history" }),
        ])
        .run();
      const service = createColdStorageService({
        dataDir,
        databasePath,
        db,
        logger: { warn: () => {} },
        notifyHistoryRewritten: () => {},
      });
      const read = () => ({
        commands: listLatestThreadStateEventRowsByThreadIds(db, {
          kind: THREAD_PROVIDER_COMMANDS_STATE_KIND,
          threadIds: [thread.id],
        }),
        goal: listLatestThreadStateEventRowsByThreadIds(db, {
          kind: LEGACY_CODEX_GOAL_EXTENSION_KIND,
          threadIds: [thread.id],
        }),
        lastTurnRequest: getLastStoredTurnRequestEvent(db, thread.id),
        options: listLatestThreadStateEventRowsByThreadIds(db, {
          kind: THREAD_SESSION_OPTIONS_STATE_KIND,
          threadIds: [thread.id],
        }),
        pending: resolvePendingThreadSessionOptions(db, thread.id),
        selections: listLatestThreadStateEventRowsByThreadIds(db, {
          kind: THREAD_SESSION_OPTION_SELECTIONS_STATE_KIND,
          threadIds: [thread.id],
        }),
      });
      const before = read();
      expect(before.goal).toHaveLength(1);
      expect(before.commands).toHaveLength(1);
      expect(before.selections).toHaveLength(1);
      expect(before.lastTurnRequest).not.toBeNull();

      const moved = await service.archiveThread(thread.id);

      expect(moved).toMatchObject({ movedRows: 1, status: "moved" });
      expect(
        db
          .select({ state: coldThreadArchives.state })
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, thread.id))
          .get(),
      ).toEqual({ state: "cold" });
      expect(read()).toEqual(before);
      await service.dispose();
    } finally {
      db.$client.close();
      await rm(dataDir, { force: true, recursive: true });
    }
  });
});
