import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { events as eventTable, getPendingInteraction } from "@bb/db";
import type { AppDeps } from "../../src/types.js";
import type { DetachableToolCall } from "../../src/services/interactions/pending-interactions-detach.fork.js";
import { seedThreadFixture, seedTurnStarted } from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

interface FakeToolCall extends DetachableToolCall {
  armed: Array<() => boolean>;
  detachCall: ReturnType<typeof vi.fn>;
  suppress: ReturnType<typeof vi.fn>;
}

function createFakeToolCall(): FakeToolCall {
  const armed: Array<() => boolean> = [];
  const suppress = vi.fn();
  const detachCall = vi.fn(() => true);
  return {
    armed,
    detachCall,
    suppress,
    armDetachOnAbort: (detach) => {
      armed.push(detach);
    },
    detachFormCall: detachCall,
    isFormDetached: () => false,
    suppressDetachedDelivery: suppress,
  };
}

function requestForm(
  deps: AppDeps,
  args: {
    threadId: string;
    holdToolCall?: boolean;
    requireAppAnswer?: boolean;
    toolCall?: DetachableToolCall;
    startDetached?: boolean;
    timeoutMs?: number;
  },
) {
  const existing = new Set(
    deps.pendingInteractions
      .listPendingThreadInteractions(args.threadId)
      .map((interaction) => interaction.id),
  );
  const pending = deps.pendingInteractions.requestPluginInteraction({
    pluginId: "auto-review",
    threadId: args.threadId,
    rendererId: "plan-approval",
    title: "Approve plan",
    payload: { plan: "Do the thing" },
    presentation: {
      label: { pending: "Waiting for plan", completed: "Plan answered" },
      icon: { glyph: "Toolbox" },
    },
    describeSubmission: null,
    timeoutMs: args.timeoutMs ?? 10_000,
    owner: { pluginId: "auto-review" },
    ...(args.holdToolCall ? { holdToolCall: true } : {}),
    ...(args.requireAppAnswer ? { requireAppAnswer: true } : {}),
    ...(args.toolCall ? { detachableToolCall: args.toolCall } : {}),
    ...(args.startDetached ? { startDetached: true } : {}),
  });
  const created = deps.pendingInteractions
    .listPendingThreadInteractions(args.threadId)
    .find((interaction) => !existing.has(interaction.id));
  return { pending, interactionId: created!.id };
}

function openHeldThread(harness: TestAppHarness, turnId: string) {
  const { thread } = seedThreadFixture(harness);
  seedTurnStarted(harness.deps, {
    threadId: thread.id,
    turnId,
    providerThreadId: `provider-${turnId}`,
  });
  return thread;
}

function lifecycleEvents(harness: TestAppHarness, threadId: string) {
  return harness.db
    .select()
    .from(eventTable)
    .where(eq(eventTable.threadId, threadId))
    .all()
    .filter((row) => row.type === "system/interaction/lifecycle")
    .map((row) => ({
      scopeKind: row.scopeKind,
      turnId: row.turnId,
      interaction: JSON.parse(row.data).interaction as {
        id: string;
        status: string;
        resolution: Record<string, unknown> | null;
      },
    }));
}

function openDetachedForm(harness: TestAppHarness, turnId: string) {
  const thread = openHeldThread(harness, turnId);
  const toolCall = createFakeToolCall();
  const form = requestForm(harness.deps, {
    threadId: thread.id,
    holdToolCall: true,
    requireAppAnswer: true,
    toolCall,
  });
  expect(toolCall.armed).toHaveLength(1);
  expect(toolCall.armed[0]!()).toBe(true);
  return { thread, toolCall, ...form };
}

describe("detaching a held plugin interaction from its turn", () => {
  it("clears the turn, appends a thread-scoped pending event and stops blocking sends", async () => {
    await withTestHarness(async (harness) => {
      const thread = openHeldThread(harness, "turn-detach");
      const toolCall = createFakeToolCall();
      const { pending, interactionId } = requestForm(harness.deps, {
        threadId: thread.id,
        holdToolCall: true,
        toolCall,
      });
      expect(
        harness.deps.pendingInteractions.hasTurnBoundPendingThreadInteraction(
          thread.id,
        ),
      ).toBe(true);

      expect(toolCall.armed[0]!()).toBe(true);

      expect(getPendingInteraction(harness.db, interactionId)).toMatchObject({
        status: "pending",
        turnId: null,
      });
      expect(
        harness.deps.pendingInteractions.hasTurnBoundPendingThreadInteraction(
          thread.id,
        ),
      ).toBe(false);
      const lifecycle = lifecycleEvents(harness, thread.id);
      expect(lifecycle.map((entry) => entry.scopeKind)).toEqual([
        "turn",
        "thread",
      ]);
      expect(lifecycle.map((entry) => entry.turnId)).toEqual([
        "turn-detach",
        null,
      ]);
      expect(lifecycle.at(-1)?.interaction).toMatchObject({
        id: interactionId,
        status: "pending",
      });
      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId,
        threadId: thread.id,
        reason: "user",
      });
      await pending;
    });
  });

  it("answers a detached form with heldTurnId and the app origin, and still refuses an API answer", async () => {
    await withTestHarness(async (harness) => {
      const { thread, interactionId, pending } = openDetachedForm(
        harness,
        "turn-answer",
      );

      await expect(
        harness.deps.pendingInteractions.respondToPluginInteraction({
          interactionId,
          threadId: thread.id,
          value: { approved: true },
          answeredVia: "api",
        }),
      ).rejects.toMatchObject({
        status: 403,
        body: { code: "app_answer_required" },
      });
      await harness.deps.pendingInteractions.respondToPluginInteraction({
        interactionId,
        threadId: thread.id,
        value: { approved: true },
        answeredVia: "app",
      });

      await expect(pending).resolves.toEqual({
        outcome: "submitted",
        value: { approved: true },
      });
      expect(lifecycleEvents(harness, thread.id).at(-1)).toMatchObject({
        scopeKind: "thread",
        interaction: {
          status: "resolved",
          resolution: {
            kind: "plugin_submitted",
            answeredVia: "app",
            heldTurnId: "turn-answer",
          },
        },
      });
    });
  });

  it("records heldTurnId on an answer to a held form that was never detached, and omits it for a non-held form", async () => {
    await withTestHarness(async (harness) => {
      const heldThread = openHeldThread(harness, "turn-held-answer");
      const held = requestForm(harness.deps, {
        threadId: heldThread.id,
        holdToolCall: true,
      });
      await harness.deps.pendingInteractions.respondToPluginInteraction({
        interactionId: held.interactionId,
        threadId: heldThread.id,
        value: "ok",
        answeredVia: "app",
      });
      await held.pending;
      expect(
        lifecycleEvents(harness, heldThread.id).at(-1)?.interaction.resolution,
      ).toMatchObject({ heldTurnId: "turn-held-answer" });

      const { thread: plainThread } = seedThreadFixture(harness);
      const plain = requestForm(harness.deps, { threadId: plainThread.id });
      await harness.deps.pendingInteractions.respondToPluginInteraction({
        interactionId: plain.interactionId,
        threadId: plainThread.id,
        value: "ok",
        answeredVia: "app",
      });
      await plain.pending;
      expect(
        lifecycleEvents(harness, plainThread.id).at(-1)?.interaction.resolution,
      ).not.toHaveProperty("heldTurnId");
    });
  });

  it("does nothing once the form was resolved", async () => {
    await withTestHarness(async (harness) => {
      const thread = openHeldThread(harness, "turn-resolved");
      const toolCall = createFakeToolCall();
      const { pending, interactionId } = requestForm(harness.deps, {
        threadId: thread.id,
        holdToolCall: true,
        toolCall,
      });
      await harness.deps.pendingInteractions.respondToPluginInteraction({
        interactionId,
        threadId: thread.id,
        value: "ok",
        answeredVia: "app",
      });
      await pending;
      const before = lifecycleEvents(harness, thread.id).length;

      expect(toolCall.armed[0]!()).toBe(false);

      expect(lifecycleEvents(harness, thread.id)).toHaveLength(before);
      expect(getPendingInteraction(harness.db, interactionId)?.turnId).toBe(
        "turn-resolved",
      );
    });
  });

  it("detaches idempotently: a second detach reports success and writes nothing", async () => {
    await withTestHarness(async (harness) => {
      const { thread, toolCall, interactionId, pending } = openDetachedForm(
        harness,
        "turn-twice",
      );
      const before = lifecycleEvents(harness, thread.id).length;

      expect(toolCall.armed[0]!()).toBe(true);

      expect(lifecycleEvents(harness, thread.id)).toHaveLength(before);
      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId,
        threadId: thread.id,
        reason: "user",
      });
      await pending;
    });
  });

  it("arms nothing for a form without a hold or without an active turn", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedThreadFixture(harness);
      const toolCall = createFakeToolCall();
      const held = requestForm(harness.deps, {
        threadId: thread.id,
        holdToolCall: true,
        toolCall,
      });
      expect(toolCall.armed).toHaveLength(0);
      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId: held.interactionId,
        threadId: thread.id,
        reason: "user",
      });
      await held.pending;

      const turnThread = openHeldThread(harness, "turn-no-hold");
      const unheld = requestForm(harness.deps, {
        threadId: turnThread.id,
        toolCall,
      });
      expect(toolCall.armed).toHaveLength(0);
      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId: unheld.interactionId,
        threadId: turnThread.id,
        reason: "user",
      });
      await unheld.pending;
    });
  });
});

describe("closing a detached form", () => {
  it("spares a detached form only when the caller asks to and closes other forms of the thread", async () => {
    await withTestHarness(async (harness) => {
      const { thread, interactionId, pending } = openDetachedForm(
        harness,
        "turn-spare",
      );
      const ordinary = requestForm(harness.deps, { threadId: thread.id });

      const interrupted =
        harness.deps.pendingInteractions.interruptPendingInteractionsForThreadIds(
          {
            threadIds: [thread.id],
            reason: "Thread stopped by user request",
            sparingDetachedForms: true,
          },
        );

      expect(interrupted.map((interaction) => interaction.id)).toEqual([
        ordinary.interactionId,
      ]);
      await expect(ordinary.pending).resolves.toEqual({
        outcome: "cancelled",
        reason: "thread-stopped",
      });
      expect(getPendingInteraction(harness.db, interactionId)?.status).toBe(
        "pending",
      );

      harness.deps.pendingInteractions.interruptPendingInteractionsForThreadIds(
        { threadIds: [thread.id], reason: "thread-deleted" },
      );
      await expect(pending).resolves.toEqual({
        outcome: "cancelled",
        reason: "thread-deleted",
      });
      expect(getPendingInteraction(harness.db, interactionId)?.status).toBe(
        "interrupted",
      );
    });
  });

  it("applies the same exclusion inside a transaction", async () => {
    await withTestHarness(async (harness) => {
      const { thread, interactionId, pending } = openDetachedForm(
        harness,
        "turn-spare-tx",
      );
      const ordinary = requestForm(harness.deps, { threadId: thread.id });

      harness.db.transaction((tx) => {
        harness.deps.pendingInteractions.interruptPendingInteractionsForThreadIdsInTransaction(
          { db: tx, hub: harness.deps.hub },
          {
            threadIds: [thread.id],
            reason: "Thread stopped by user request",
            sparingDetachedForms: true,
          },
        );
      });

      await expect(ordinary.pending).resolves.toMatchObject({
        outcome: "cancelled",
      });
      expect(getPendingInteraction(harness.db, interactionId)?.status).toBe(
        "pending",
      );
      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId,
        threadId: thread.id,
        reason: "user",
      });
      await pending;
    });
  });

  it("closes a detached form when its plugin is disposed", async () => {
    await withTestHarness(async (harness) => {
      const { interactionId, pending } = openDetachedForm(
        harness,
        "turn-dispose",
      );

      harness.deps.pendingInteractions.interruptPluginInteractions(
        "auto-review",
      );

      await expect(pending).resolves.toEqual({
        outcome: "cancelled",
        reason: "plugin-disposed",
      });
      expect(getPendingInteraction(harness.db, interactionId)?.status).toBe(
        "interrupted",
      );
    });
  });
});

describe("cancelling a detached form delivers nothing", () => {
  it("marks the tool call for a user cancel after detach", async () => {
    await withTestHarness(async (harness) => {
      const { thread, toolCall, interactionId, pending } = openDetachedForm(
        harness,
        "turn-cancel",
      );

      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId,
        threadId: thread.id,
        reason: "user",
      });

      await expect(pending).resolves.toEqual({
        outcome: "cancelled",
        reason: "user",
      });
      expect(toolCall.suppress).toHaveBeenCalledWith({
        interactionId,
        reason: "user",
      });
    });
  });

  it("marks the tool call when the form times out after detach", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await withTestHarness(async (harness) => {
        const thread = openHeldThread(harness, "turn-timeout");
        const toolCall = createFakeToolCall();
        const { pending, interactionId } = requestForm(harness.deps, {
          threadId: thread.id,
          holdToolCall: true,
          timeoutMs: 5_000,
          toolCall,
        });
        toolCall.armed[0]!();

        vi.advanceTimersByTime(5_000);

        await expect(pending).resolves.toEqual({
          outcome: "cancelled",
          reason: "timeout",
        });
        expect(toolCall.suppress).toHaveBeenCalledWith({
          interactionId,
          reason: "timeout",
        });
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not mark the tool call for an answer or a cancel before detach", async () => {
    await withTestHarness(async (harness) => {
      const answered = openDetachedForm(harness, "turn-answered");
      await harness.deps.pendingInteractions.respondToPluginInteraction({
        interactionId: answered.interactionId,
        threadId: answered.thread.id,
        value: "ok",
        answeredVia: "app",
      });
      await answered.pending;
      expect(answered.toolCall.suppress).not.toHaveBeenCalled();

      const thread = openHeldThread(harness, "turn-before-detach");
      const toolCall = createFakeToolCall();
      const early = requestForm(harness.deps, {
        threadId: thread.id,
        holdToolCall: true,
        toolCall,
      });
      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId: early.interactionId,
        threadId: thread.id,
        reason: "user",
      });
      await early.pending;
      expect(toolCall.suppress).not.toHaveBeenCalled();
    });
  });
});

describe("every cancelled outcome after a detach delivers nothing", () => {
  for (const [name, close] of [
    [
      "a plugin dispose",
      (harness: TestAppHarness) =>
        harness.deps.pendingInteractions.interruptPluginInteractions(
          "auto-review",
        ),
    ],
    [
      "a thread delete",
      (harness: TestAppHarness, threadId: string) =>
        harness.deps.pendingInteractions.interruptPendingInteractionsForThreadIds(
          { threadIds: [threadId], reason: "thread-deleted" },
        ),
    ],
    [
      "a machine removal",
      (harness: TestAppHarness, threadId: string) =>
        harness.deps.pendingInteractions.interruptPendingInteractionsForThreadIds(
          {
            threadIds: [threadId],
            reason: "Thread stopped because the machine was removed",
            sparingDetachedForms: false,
          },
        ),
    ],
  ] as const) {
    it(`marks the tool call for ${name}`, async () => {
      await withTestHarness(async (harness) => {
        const { thread, toolCall, interactionId, pending } = openDetachedForm(
          harness,
          `turn-close-${name.replaceAll(" ", "-")}`,
        );

        close(harness, thread.id);

        await pending;
        expect(toolCall.suppress).toHaveBeenCalledWith({
          interactionId,
          reason: expect.any(String),
        });
      });
    });
  }
});

describe("detaching before the round-trip abort arrives", () => {
  it("detaches an opted-in held form and its tool call when a sparing interrupt comes first", async () => {
    await withTestHarness(async (harness) => {
      const thread = openHeldThread(harness, "turn-sparing-first");
      const toolCall = createFakeToolCall();
      const { pending, interactionId } = requestForm(harness.deps, {
        threadId: thread.id,
        holdToolCall: true,
        toolCall,
      });

      const interrupted =
        harness.deps.pendingInteractions.interruptPendingInteractionsForThreadIds(
          {
            threadIds: [thread.id],
            reason: "Thread stopped by user request",
            sparingDetachedForms: true,
          },
        );

      expect(interrupted).toEqual([]);
      expect(toolCall.detachCall).toHaveBeenCalledTimes(1);
      expect(getPendingInteraction(harness.db, interactionId)).toMatchObject({
        status: "pending",
        turnId: null,
      });
      expect(
        lifecycleEvents(harness, thread.id).map((e) => e.scopeKind),
      ).toEqual(["turn", "thread"]);
      expect(toolCall.armed[0]!()).toBe(true);
      expect(lifecycleEvents(harness, thread.id)).toHaveLength(2);
      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId,
        threadId: thread.id,
        reason: "user",
      });
      await pending;
    });
  });

  it("detaches inside a transaction too", async () => {
    await withTestHarness(async (harness) => {
      const thread = openHeldThread(harness, "turn-sparing-tx");
      const toolCall = createFakeToolCall();
      const { pending, interactionId } = requestForm(harness.deps, {
        threadId: thread.id,
        holdToolCall: true,
        toolCall,
      });

      harness.db.transaction((tx) => {
        harness.deps.pendingInteractions.interruptPendingInteractionsForThreadIdsInTransaction(
          { db: tx, hub: harness.deps.hub },
          {
            threadIds: [thread.id],
            reason: "Thread stopped by user request",
            sparingDetachedForms: true,
          },
        );
      });

      expect(toolCall.detachCall).toHaveBeenCalledTimes(1);
      expect(getPendingInteraction(harness.db, interactionId)).toMatchObject({
        status: "pending",
        turnId: null,
      });
      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId,
        threadId: thread.id,
        reason: "user",
      });
      await pending;
    });
  });

  it("closes an opted-in held form on a non-sparing interrupt", async () => {
    await withTestHarness(async (harness) => {
      const thread = openHeldThread(harness, "turn-nonsparing");
      const toolCall = createFakeToolCall();
      const { pending, interactionId } = requestForm(harness.deps, {
        threadId: thread.id,
        holdToolCall: true,
        toolCall,
      });

      harness.deps.pendingInteractions.interruptPendingInteractionsForThreadIds(
        { threadIds: [thread.id], reason: "thread-deleted" },
      );

      await expect(pending).resolves.toMatchObject({ outcome: "cancelled" });
      expect(toolCall.detachCall).not.toHaveBeenCalled();
      expect(getPendingInteraction(harness.db, interactionId)?.status).toBe(
        "interrupted",
      );
    });
  });

  it("does not detach a held form that never opted in", async () => {
    await withTestHarness(async (harness) => {
      const thread = openHeldThread(harness, "turn-not-opted");
      const { pending, interactionId } = requestForm(harness.deps, {
        threadId: thread.id,
        holdToolCall: true,
      });

      harness.deps.pendingInteractions.interruptPendingInteractionsForThreadIds(
        {
          threadIds: [thread.id],
          reason: "Thread stopped by user request",
          sparingDetachedForms: true,
        },
      );

      await expect(pending).resolves.toMatchObject({ outcome: "cancelled" });
      expect(getPendingInteraction(harness.db, interactionId)?.status).toBe(
        "interrupted",
      );
    });
  });
});

describe("a form opened from an already detached call", () => {
  it("is thread-scoped, flagged detached, spared by a stop and suppressed on cancel", async () => {
    await withTestHarness(async (harness) => {
      const thread = openHeldThread(harness, "turn-unrelated");
      const toolCall = createFakeToolCall();
      const { pending, interactionId } = requestForm(harness.deps, {
        threadId: thread.id,
        toolCall,
        startDetached: true,
        requireAppAnswer: true,
      });
      expect(getPendingInteraction(harness.db, interactionId)).toMatchObject({
        status: "pending",
        turnId: null,
      });
      expect(toolCall.armed).toHaveLength(0);

      harness.deps.pendingInteractions.interruptPendingInteractionsForThreadIds(
        {
          threadIds: [thread.id],
          reason: "Thread stopped by user request",
          sparingDetachedForms: true,
        },
      );
      expect(getPendingInteraction(harness.db, interactionId)?.status).toBe(
        "pending",
      );

      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId,
        threadId: thread.id,
        reason: "user",
      });
      await pending;
      expect(toolCall.suppress).toHaveBeenCalledWith({
        interactionId,
        reason: "user",
      });
    });
  });
});

describe("closing opted-in forms for an archived thread", () => {
  it("interrupts detached and held opted-in forms but not ordinary forms", async () => {
    await withTestHarness(async (harness) => {
      const detached = openDetachedForm(harness, "turn-archive");
      const heldToolCall = createFakeToolCall();
      const held = requestForm(harness.deps, {
        threadId: detached.thread.id,
        holdToolCall: true,
        toolCall: heldToolCall,
      });
      const ordinary = requestForm(harness.deps, {
        threadId: detached.thread.id,
      });

      const closed = harness.deps.pendingInteractions.closeOptedInPluginForms({
        reason: "Thread archived",
        threadIds: [detached.thread.id],
      });

      expect(closed.map((interaction) => interaction.id).sort()).toEqual(
        [detached.interactionId, held.interactionId].sort(),
      );
      await detached.pending;
      await held.pending;
      expect(detached.toolCall.suppress).toHaveBeenCalled();
      expect(
        getPendingInteraction(harness.db, ordinary.interactionId)?.status,
      ).toBe("pending");
      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId: ordinary.interactionId,
        threadId: detached.thread.id,
        reason: "user",
      });
      await ordinary.pending;
    });
  });
});
