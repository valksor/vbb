import { afterEach, describe, expect, it, vi } from "vitest";
import { createMigratedConnection } from "@bb/db/testing";
import {
  createEnvironment,
  claimQueuedThreadMessageGroup,
  createProject,
  createQueuedThreadMessage,
  createThread,
  deleteClaimedQueuedThreadMessageBatchInTransaction,
  getQueuedThreadMessage,
  getPluginKvValue,
  getThreadPluginMetadata,
  noopNotifier,
  setPluginKvValue,
  upsertHost,
} from "@bb/db";
import { createThreadPreferenceApprovals } from "./plugin-thread-preference-approval.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { createTestAppHarness } from "../../../test/helpers/test-app.js";
import {
  seedEnvironment,
  seedHost,
  seedProjectWithSource,
  seedThread,
} from "../../../test/helpers/seed.js";

const descriptor = {
  title: "Change auto-review for this thread",
  checkingDetail:
    "BB will discard reviews that have not been sent. Reviews already sent can finish.",
  clearingDetail:
    "This thread will follow the project or global setting. If auto-review is enabled, it can review edits made after this change in the current turn.",
  preferenceKeyPrefix: "thread-review-opt-out:",
  deferralKeyPrefix: "deferral:",
};

const connections: ReturnType<typeof createMigratedConnection>[] = [];
afterEach(() => {
  for (const db of connections.splice(0)) db.$client.close();
});

function setup() {
  const db = createMigratedConnection();
  connections.push(db);
  const host = upsertHost(db, noopNotifier, {
    name: "host",
    type: "persistent",
  });
  const { project } = createProject(db, noopNotifier, {
    name: "project",
    source: { type: "local_path", hostId: host.id, path: "/test" },
  });
  const environment = createEnvironment(db, noopNotifier, {
    hostId: host.id,
    projectId: project.id,
    path: "/test",
    providerOwnsPath: false,
  });
  const thread = createThread(db, noopNotifier, {
    projectId: project.id,
    environmentId: environment.id,
    providerId: "codex",
    title: "Example",
  });
  const onCancelled = vi.fn();
  const approvals = createThreadPreferenceApprovals(db, onCancelled);
  const owner = {};
  const handler = {};
  let current = true;
  const prepare = (skipAutoReview = true, onCommitted?: () => void) =>
    approvals.prepare({
      pluginId: "auto-review",
      owner,
      handler,
      input: { threadId: thread.id, skipAutoReview },
      descriptor,
      isCurrent: () => current,
      onCommitted,
    });
  const claim = (approval: object) => approvals.claim(approval, owner, handler);
  return {
    db,
    thread,
    approvals,
    owner,
    handler,
    prepare,
    claim,
    project,
    onCancelled,
    revoke: () => {
      current = false;
    },
    restore: () => {
      current = true;
    },
  };
}

function queue(
  db: ReturnType<typeof createMigratedConnection>,
  threadId: string,
  originPluginId = "auto-review",
) {
  return createQueuedThreadMessage(db, noopNotifier, {
    threadId,
    origin: "plugin",
    originPluginId,
    content: [{ type: "text", text: "review", mentions: [] }],
    model: "gpt-5",
    reasoningLevel: "medium",
    permissionMode: "auto",
    serviceTier: "default",
    waitingOn: null,
    sendAt: null,
    payload: { kind: "inline" },
    systemNotice: null,
  });
}

describe("thread preference approval", () => {
  it("binds a bounded label to the stable thread id", () => {
    const { db, thread, prepare } = setup();
    db.$client
      .prepare("UPDATE threads SET title = ? WHERE id = ?")
      .run("x".repeat(3000), thread.id);
    const title = prepare().title;
    expect(title.length).toBeLessThanOrEqual(2048);
    expect(title.endsWith(`… (${thread.id})`)).toBe(true);
  });

  it("allows an eligible personal thread and rejects a deleted or changed project", () => {
    const a = setup();
    a.db.$client
      .prepare(
        "UPDATE threads SET project_id = (SELECT id FROM projects WHERE kind = 'personal') WHERE id = ?",
      )
      .run(a.thread.id);
    a.db.$client
      .prepare(
        "UPDATE environments SET project_id = (SELECT id FROM projects WHERE kind = 'personal') WHERE id = ?",
      )
      .run(a.thread.environmentId);
    expect(
      a
        .claim(a.prepare().approval)!
        .commit({ set: {}, remove: [], removeDeferral: false }),
    ).toEqual([]);
    const b = setup();
    const approval = b.claim(b.prepare().approval)!;
    b.db.$client
      .prepare("UPDATE projects SET deleted_at = 1 WHERE id = ?")
      .run(b.project.id);
    expect(() =>
      approval.commit({ set: {}, remove: [], removeDeferral: false }),
    ).toThrow();
    const c = setup();
    c.db.$client
      .prepare("UPDATE projects SET deleted_at = 1 WHERE id = ?")
      .run(c.project.id);
    expect(() => c.prepare()).toThrow();
    const d = setup();
    const changed = d.claim(d.prepare().approval)!;
    d.db.$client
      .prepare(
        "UPDATE threads SET project_id = (SELECT id FROM projects WHERE kind = 'personal') WHERE id = ?",
      )
      .run(d.thread.id);
    expect(() =>
      changed.commit({ set: {}, remove: [], removeDeferral: false }),
    ).toThrow();
  });

  it("reports a committed result even if the audit callback throws", () => {
    const { prepare, claim } = setup();
    let observedCommitted = false;
    const callback = vi.fn(() => {
      observedCommitted = prepared.isCommitted();
      throw new Error("failed");
    });
    const prepared = prepare(true, callback);
    expect(
      claim(prepared.approval)!.commit({
        set: {},
        remove: [],
        removeDeferral: false,
      }),
    ).toEqual([]);
    expect(prepared.isCommitted()).toBe(true);
    expect(observedCommitted).toBe(true);
    expect(callback).toHaveBeenCalledOnce();
  });

  it("does not withdraw queued work when clearing and rejects more than two IDs", () => {
    const { db, thread, claim, prepare } = setup();
    const row = queue(db, thread.id);
    const clear = claim(prepare(false).approval)!;
    expect(
      clear.commit({
        set: {},
        remove: [],
        removeDeferral: false,
        cancelQueuedEntryIds: [row.id],
      }),
    ).toEqual([]);
    expect(getQueuedThreadMessage(db, row.id)).not.toBeNull();
    const checked = claim(prepare().approval)!;
    expect(() =>
      checked.commit({
        set: {},
        remove: [],
        removeDeferral: false,
        cancelQueuedEntryIds: ["one", "two", "three"],
      }),
    ).toThrow();
    expect(getQueuedThreadMessage(db, row.id)).not.toBeNull();
  });

  it("withdraws claimed work before delivery and invalidates the claim", () => {
    const { db, thread, claim, prepare, onCancelled } = setup();
    const row = queue(db, thread.id);
    const claimed = claimQueuedThreadMessageGroup(db, noopNotifier, row.id, {
      kind: "explicit-send",
    });
    if (!claimed) throw new Error("queue claim failed");
    const result = claim(prepare().approval)!.commit({
      set: { state: "standing" },
      remove: [],
      removeDeferral: false,
      cancelQueuedEntryIds: [row.id],
      onQueueCancellation: {
        entryId: row.id,
        set: { state: "cancelled" },
        remove: [],
      },
    });
    expect(result).toEqual([row.id]);
    expect(
      db.transaction((tx) =>
        deleteClaimedQueuedThreadMessageBatchInTransaction(tx, {
          queuedMessages: claimed,
        }),
      ),
    ).toBe(false);
    expect(
      getThreadPluginMetadata(db, thread.id, "auto-review").metadata,
    ).toEqual({ state: "cancelled" });
    expect(onCancelled).toHaveBeenCalledOnce();
  });

  it("preserves state after delivery and does not cancel other owners or threads", () => {
    const { db, thread, project, claim, prepare } = setup();
    const delivered = queue(db, thread.id);
    const claimed = claimQueuedThreadMessageGroup(
      db,
      noopNotifier,
      delivered.id,
      { kind: "explicit-send" },
    );
    if (!claimed) throw new Error("queue claim failed");
    expect(
      db.transaction((tx) =>
        deleteClaimedQueuedThreadMessageBatchInTransaction(tx, {
          queuedMessages: claimed,
        }),
      ),
    ).toBe(true);
    const other = queue(db, thread.id, "other");
    const otherThread = createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
    });
    const wrongThread = queue(db, otherThread.id);
    const authorization = claim(prepare().approval)!;
    expect(
      authorization.commit({
        set: { state: "in-flight" },
        remove: [],
        removeDeferral: false,
        cancelQueuedEntryIds: [delivered.id],
        onQueueCancellation: {
          entryId: delivered.id,
          set: { state: "cancelled" },
          remove: [],
        },
      }),
    ).toEqual([]);
    expect(
      claim(prepare().approval)!.commit({
        set: {},
        remove: [],
        removeDeferral: false,
        cancelQueuedEntryIds: [other.id, wrongThread.id],
        onQueueCancellation: {
          entryId: wrongThread.id,
          set: { state: "cancelled" },
          remove: [],
        },
      }),
    ).toEqual([]);
    expect(getQueuedThreadMessage(db, other.id)).not.toBeNull();
    expect(getQueuedThreadMessage(db, wrongThread.id)).not.toBeNull();
    expect(
      getThreadPluginMetadata(db, thread.id, "auto-review").metadata,
    ).toEqual({ state: "in-flight" });
  });
  it("denies generic RPC and accepts one approved dispatch", async () => {
    const harness = await createTestAppHarness();
    const dir = await mkdtemp(join(tmpdir(), "bb-approval-plugin-"));
    try {
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "bb-plugin-approval-fixture",
          version: "0.1.0",
          bb: {
            name: "Approval fixture",
            description: "Approval fixture",
            branding: { icon: "Zap" },
            server: "./server.ts",
          },
        }),
      );
      await writeFile(
        join(dir, "server.ts"),
        "export default function plugin() {}\n",
      );
      await harness.pluginService.installPath(dir);
      const api = harness.pluginService.getApi("approval-fixture");
      if (!api) throw new Error("fixture plugin did not load");
      const cancelled = vi.fn();
      api.events.on("message.cancelled", cancelled);
      let queuedId = "";
      expect(() =>
        api.rpc.register(
          {
            invalid: {
              input: z.null(),
              output: z.null(),
              experimental_threadPreferenceApproval: {
                ...descriptor,
                title: 1,
              },
            },
          } as never,
          { invalid: () => null } as never,
        ),
      ).toThrow();
      api.rpc.register(
        defineRpcContract({
          setThreadReviewPreference: {
            input: z.object({
              threadId: z.string(),
              skipAutoReview: z.boolean(),
            }),
            output: z.boolean(),
            experimental_threadPreferenceApproval: descriptor,
          },
        }),
        {
          setThreadReviewPreference(input, context) {
            context.experimental_threadPreferenceApproval?.commit({
              set: { state: "stopped" },
              remove: [],
              removeDeferral: true,
              cancelQueuedEntryIds: [queuedId],
            });
            return input.skipAutoReview;
          },
        },
        { experimental_discoverable: true },
      );
      const host = seedHost(harness.deps);
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      queuedId = queue(harness.db, thread.id, "approval-fixture").id;
      const notifyThread = vi.spyOn(harness.hub, "notifyThread");
      const input = { threadId: thread.id, skipAutoReview: true };
      const published = harness.pluginService.discoverRpc({
        pluginId: "approval-fixture",
      });
      expect(published).toHaveLength(1);
      expect(published[0]).not.toHaveProperty(
        "experimental_threadPreferenceApproval",
      );
      const lookup = harness.pluginService.getRpcHandler(
        "approval-fixture",
        "setThreadReviewPreference",
      );
      if (lookup.outcome !== "found")
        throw new Error("fixture method did not register");
      expect(
        await harness.pluginService.invokeRpcHandler(
          lookup.owner,
          "setThreadReviewPreference",
          lookup.value,
          input,
          { kind: "client" },
          null,
        ),
      ).toEqual({
        ok: false,
        error: {
          code: "forbidden",
          message: "Confirm this change in BB Desktop.",
        },
      });
      const prepared =
        await harness.pluginService.prepareThreadPreferenceApproval({
          pluginId: "approval-fixture",
          method: "setThreadReviewPreference",
          input,
          isCurrent: () => true,
        });
      expect(
        await harness.pluginService.invokeThreadPreferenceApproval(
          prepared.approval,
        ),
      ).toEqual({ ok: true, result: true });
      expect(notifyThread).toHaveBeenCalledWith(thread.id, ["queue-changed"]);
      await vi.waitFor(() =>
        expect(cancelled).toHaveBeenCalledWith(
          expect.objectContaining({
            entry: expect.objectContaining({ id: queuedId }),
          }),
        ),
      );
      expect(
        await harness.pluginService.invokeThreadPreferenceApproval(
          prepared.approval,
        ),
      ).toEqual({
        ok: false,
        error: {
          code: "forbidden",
          message: "Confirm this change in BB Desktop.",
        },
      });
      expect(
        getPluginKvValue(
          harness.db,
          "approval-fixture",
          `thread-review-opt-out:${thread.id}`,
        ),
      ).toBe("true");
    } finally {
      await harness.cleanup();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("commits metadata, preference and deferral together and rejects replay", () => {
    const { db, thread, approvals, owner, handler, prepare, claim, revoke } =
      setup();
    setPluginKvValue(db, "auto-review", `deferral:${thread.id}`, "1");
    const prepared = prepare();
    const authorization = claim(prepared.approval);
    expect(prepared.isCommitted()).toBe(false);
    expect(authorization).not.toBeNull();
    expect(approvals.claim(prepared.approval, owner, handler)).toBeNull();
    authorization!.commit({
      set: { state: "stopped" },
      remove: [],
      removeDeferral: true,
    });
    expect(() =>
      authorization!.commit({ set: {}, remove: [], removeDeferral: false }),
    ).toThrow();
    revoke();
    expect(prepared.isCommitted()).toBe(true);
    expect(
      getPluginKvValue(db, "auto-review", `thread-review-opt-out:${thread.id}`),
    ).toBe("true");
    expect(
      getPluginKvValue(db, "auto-review", `deferral:${thread.id}`),
    ).toBeUndefined();
    expect(
      getThreadPluginMetadata(db, thread.id, "auto-review").metadata,
    ).toEqual({ state: "stopped" });
  });

  it("clears the approved preference", () => {
    const { db, thread, claim, prepare } = setup();
    setPluginKvValue(
      db,
      "auto-review",
      `thread-review-opt-out:${thread.id}`,
      "true",
    );
    const clear = claim(prepare(false).approval)!;
    clear.commit({ set: {}, remove: ["state"], removeDeferral: false });
    expect(
      getPluginKvValue(db, "auto-review", `thread-review-opt-out:${thread.id}`),
    ).toBeUndefined();
  });

  it("rejects revoked claims and stale thread eligibility", () => {
    const a = setup();
    const authorization = a.claim(a.prepare().approval)!;
    a.revoke();
    expect(() =>
      authorization.commit({ set: {}, remove: [], removeDeferral: true }),
    ).toThrow();
    a.restore();
    expect(() =>
      authorization.commit({ set: {}, remove: [], removeDeferral: true }),
    ).toThrow();
    const b = setup();
    const stale = b.claim(b.prepare().approval)!;
    b.db.$client
      .prepare("UPDATE threads SET archived_at = 1 WHERE id = ?")
      .run(b.thread.id);
    expect(() =>
      stale.commit({ set: {}, remove: [], removeDeferral: true }),
    ).toThrow();
    expect(
      getPluginKvValue(
        b.db,
        "auto-review",
        `thread-review-opt-out:${b.thread.id}`,
      ),
    ).toBeUndefined();
  });

  it("rejects forged claims and commits after the dispatch closes", () => {
    const { approvals, owner, handler, prepare, claim } = setup();
    const prepared = prepare();
    expect(approvals.claim({}, owner, handler)).toBeNull();
    expect(approvals.claim(prepared.approval, {}, handler)).toBeNull();
    const authorization = claim(prepared.approval)!;
    authorization.close();
    expect(() =>
      authorization.commit({ set: {}, remove: [], removeDeferral: false }),
    ).toThrow();
  });

  it("rolls back metadata when a later KV write fails", () => {
    const { db, thread, claim, prepare, onCancelled } = setup();
    const queued = queue(db, thread.id);
    setPluginKvValue(db, "auto-review", `deferral:${thread.id}`, "1");
    db.$client.exec(
      "CREATE TRIGGER reject_preference BEFORE INSERT ON plugin_kv BEGIN SELECT RAISE(ABORT, 'rejected'); END",
    );
    const prepared = prepare();
    const authorization = claim(prepared.approval)!;
    expect(() =>
      authorization.commit({
        set: { state: "stopped" },
        remove: [],
        removeDeferral: true,
        cancelQueuedEntryIds: [queued.id],
      }),
    ).toThrow();
    expect(prepared.isCommitted()).toBe(false);
    expect(getQueuedThreadMessage(db, queued.id)).not.toBeNull();
    expect(onCancelled).not.toHaveBeenCalled();
    expect(
      getThreadPluginMetadata(db, thread.id, "auto-review").metadata,
    ).toEqual({});
    expect(getPluginKvValue(db, "auto-review", `deferral:${thread.id}`)).toBe(
      "1",
    );
    expect(
      getPluginKvValue(db, "auto-review", `thread-review-opt-out:${thread.id}`),
    ).toBeUndefined();
  });
});
