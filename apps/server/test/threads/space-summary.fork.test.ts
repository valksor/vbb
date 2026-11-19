import { createHash } from "node:crypto";
import {
  createSpace,
  deleteSpace,
  deleteThread,
  getEnvironment,
  getLatestSessionForHost,
  getLatestThreadSequence,
  getThread,
  noopNotifier,
  setAiServiceSelection,
  spaceThreadSummaries,
  updateThread,
} from "@bb/db";
import { turnScope } from "@bb/domain";
import { groupHostDaemonEvents } from "@bb/host-daemon-contract";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  runSpaceThreadSummary,
  SPACE_SUMMARY_MAX_CHARS,
  SPACE_SUMMARY_MAX_OUTPUT_CHARS,
} from "../../src/services/spaces/space-summary.fork.js";
import { registerFakeAiService } from "../helpers/ai-services.js";
import { internalAuthHeaders } from "../helpers/commands.js";
import {
  seedStoredEvent,
  seedThreadFixture,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const PROVIDER_THREAD_ID = "provider-thread-1";

function seedSpace(harness: TestAppHarness, name: string) {
  const result = createSpace(harness.db, noopNotifier, { name });
  if (result.status !== "created") throw new Error("Expected Space");
  return result.space;
}

function nextSequence(harness: TestAppHarness, threadId: string): number {
  return getLatestThreadSequence(harness.db, { threadId }) + 1;
}

function seedFinishedTurn(
  harness: TestAppHarness,
  args: { threadId: string; turnId: string; text: string | null },
  insertCompletion = true,
): number {
  const { threadId, turnId } = args;
  seedTurnStarted(harness.deps, {
    threadId,
    turnId,
    providerThreadId: PROVIDER_THREAD_ID,
  });
  if (args.text !== null) {
    seedStoredEvent(harness.deps, {
      providerThreadId: PROVIDER_THREAD_ID,
      threadId,
      sequence: nextSequence(harness, threadId),
      type: "item/completed",
      scope: turnScope(turnId),
      itemId: `msg-${turnId}`,
      itemKind: "agentMessage",
      data: {
        item: { id: `msg-${turnId}`, type: "agentMessage", text: args.text },
      },
    });
  }
  const completedSequence = nextSequence(harness, threadId);
  if (insertCompletion) {
    seedStoredEvent(harness.deps, {
      providerThreadId: PROVIDER_THREAD_ID,
      threadId,
      sequence: completedSequence,
      type: "turn/completed",
      scope: turnScope(turnId),
      itemId: null,
      itemKind: null,
      data: { status: "completed" },
    });
  }
  return completedSequence;
}

async function completeTurn(
  harness: TestAppHarness,
  args: { threadId: string; turnId: string; text: string | null },
): Promise<number> {
  const sequence = seedFinishedTurn(harness, args, false);
  const thread = getThread(harness.db, args.threadId)!;
  const environment = getEnvironment(harness.db, thread.environmentId!)!;
  const session = getLatestSessionForHost(harness.db, { hostId: environment.hostId })!;
  const response = await harness.app.request("/internal/session/events", {
    method: "POST",
    headers: internalAuthHeaders(harness, { hostId: environment.hostId }),
    body: JSON.stringify({
      sessionId: session.id,
      eventGroups: groupHostDaemonEvents([{
        threadId: args.threadId,
        event: {
          type: "turn/completed",
          threadId: args.threadId,
          providerThreadId: PROVIDER_THREAD_ID,
          scope: turnScope(args.turnId),
          status: "completed",
        },
      }]),
    }),
  });
  expect(response.status).toBe(200);
  return sequence;
}

function readSummary(harness: TestAppHarness, threadId: string) {
  return (
    harness.db
      .select()
      .from(spaceThreadSummaries)
      .where(eq(spaceThreadSummaries.threadId, threadId))
      .get() ?? null
  );
}

function inputText(title: string, reply: string): string {
  return `Thread title: ${title}\n\nFinal reply:\n${reply}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function setupSpaceThread(harness: TestAppHarness, spaceId: string | null) {
  return seedThreadFixture(harness, {
    thread: { status: "active", spaceId, title: "Payments endpoint" },
  }).thread;
}

function gate() {
  let release: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { opened, release };
}

describe("Space thread summaries", () => {
  it("makes no AI call and stores no row when the task is off", async () => {
    await withTestHarness(async (harness) => {
      const fake = registerFakeAiService(harness.deps.aiServices);
      setAiServiceSelection(harness.db, "space-summary", { mode: "off" });
      const space = seedSpace(harness, "Alpha");
      const thread = setupSpaceThread(harness, space.id);

      const sequence = await completeTurn(harness, {
        threadId: thread.id,
        turnId: "turn-1",
        text: "Shipped it.",
      });
      await runSpaceThreadSummary(harness.deps, {
        threadId: thread.id,
        sourceTurnSeq: sequence,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(fake.completeCalls).toEqual([]);
      expect(readSummary(harness, thread.id)).toBeNull();
    });
  });

  it("makes no AI call and stores no row for a hidden thread", async () => {
    await withTestHarness(async (harness) => {
      const fake = registerFakeAiService(harness.deps.aiServices);
      const space = seedSpace(harness, "Alpha");
      const thread = setupSpaceThread(harness, space.id);
      updateThread(harness.db, noopNotifier, thread.id, {
        visibility: "hidden",
      });

      const sequence = await completeTurn(harness, {
        threadId: thread.id,
        turnId: "turn-1",
        text: "Shipped it.",
      });
      await runSpaceThreadSummary(harness.deps, {
        threadId: thread.id,
        sourceTurnSeq: sequence,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(fake.completeCalls).toEqual([]);
      expect(readSummary(harness, thread.id)).toBeNull();
    });
  });

  it("writes the summary, turn sequence and hash when the thread goes idle", async () => {
    await withTestHarness(async (harness) => {
      const fake = registerFakeAiService(harness.deps.aiServices, {
        complete: async () => "Added the payments endpoint.",
      });
      const space = seedSpace(harness, "Alpha");
      const thread = setupSpaceThread(harness, space.id);

      const sequence = await completeTurn(harness, {
        threadId: thread.id,
        turnId: "turn-1",
        text: "Shipped the endpoint and its tests.",
      });

      await expect
        .poll(() => readSummary(harness, thread.id))
        .toMatchObject({
          summary: "Added the payments endpoint.",
          sourceTurnSeq: sequence,
          outputHash: sha256(
            inputText(
              "Payments endpoint",
              "Shipped the endpoint and its tests.",
            ),
          ),
        });
      expect(getThread(harness.db, thread.id)?.status).toBe("idle");
      expect(fake.completeCalls).toHaveLength(1);
      expect(fake.completeCalls[0]?.prompt).toContain(
        inputText("Payments endpoint", "Shipped the endpoint and its tests."),
      );
    });
  });

  it("sends only the final reply, cut to 8000 characters", async () => {
    await withTestHarness(async (harness) => {
      const fake = registerFakeAiService(harness.deps.aiServices);
      const space = seedSpace(harness, "Alpha");
      const thread = setupSpaceThread(harness, space.id);
      seedTurnStarted(harness.deps, {
        threadId: thread.id,
        turnId: "turn-1",
        providerThreadId: PROVIDER_THREAD_ID,
      });
      seedStoredEvent(harness.deps, {
      providerThreadId: PROVIDER_THREAD_ID,
        threadId: thread.id,
        sequence: nextSequence(harness, thread.id),
        type: "item/completed",
        scope: turnScope("turn-1"),
        itemId: "tool-1",
        itemKind: "toolCall",
        data: { item: { id: "tool-1", type: "toolCall" } },
      });
      seedStoredEvent(harness.deps, {
      providerThreadId: PROVIDER_THREAD_ID,
        threadId: thread.id,
        sequence: nextSequence(harness, thread.id),
        type: "item/completed",
        scope: turnScope("turn-1"),
        itemId: "msg-1",
        itemKind: "agentMessage",
        data: {
          item: {
            id: "msg-1",
            type: "agentMessage",
            text: `${"x".repeat(SPACE_SUMMARY_MAX_OUTPUT_CHARS)}TAIL`,
          },
        },
      });

      await runSpaceThreadSummary(harness.deps, {
        threadId: thread.id,
        sourceTurnSeq: 1,
      });

      const prompt = fake.completeCalls[0]?.prompt ?? "";
      expect(prompt).toContain("x".repeat(SPACE_SUMMARY_MAX_OUTPUT_CHARS));
      expect(prompt).not.toContain("TAIL");
      expect(prompt).not.toContain("toolCall");
    });
  });

  it("keeps several lines, drops a Summary label and cuts to 600 characters", async () => {
    await withTestHarness(async (harness) => {
      const replies = [
        "Summary: Built the endpoint.\n  Added tests.\nOpen: rate limits.\n",
        `${"a".repeat(400)}\n${"b".repeat(400)}`,
        "  \n ",
      ];
      let call = 0;
      registerFakeAiService(harness.deps.aiServices, {
        complete: async () => replies[call++] ?? "",
      });
      const space = seedSpace(harness, "Alpha");
      const thread = setupSpaceThread(harness, space.id);

      await runSpaceThreadSummary(harness.deps, {
        threadId: thread.id,
        sourceTurnSeq: seedFinishedTurn(harness, {
          threadId: thread.id,
          turnId: "turn-1",
          text: "first",
        }),
      });
      expect(readSummary(harness, thread.id)?.summary).toBe(
        "Built the endpoint.\n  Added tests.\nOpen: rate limits.",
      );

      await runSpaceThreadSummary(harness.deps, {
        threadId: thread.id,
        sourceTurnSeq: seedFinishedTurn(harness, {
          threadId: thread.id,
          turnId: "turn-2",
          text: "second",
        }),
      });
      const long = readSummary(harness, thread.id)?.summary ?? "";
      expect(long).toHaveLength(SPACE_SUMMARY_MAX_CHARS);
      expect(long.split("\n")).toHaveLength(2);

      const before = readSummary(harness, thread.id);
      await runSpaceThreadSummary(harness.deps, {
        threadId: thread.id,
        sourceTurnSeq: seedFinishedTurn(harness, {
          threadId: thread.id,
          turnId: "turn-3",
          text: "third",
        }),
      });
      expect(readSummary(harness, thread.id)).toEqual(before);
    });
  });

  it("skips the AI call when the final output is unchanged", async () => {
    await withTestHarness(async (harness) => {
      const fake = registerFakeAiService(harness.deps.aiServices);
      const space = seedSpace(harness, "Alpha");
      const thread = setupSpaceThread(harness, space.id);

      const first = seedFinishedTurn(harness, {
        threadId: thread.id,
        turnId: "turn-1",
        text: "Same result.",
      });
      await runSpaceThreadSummary(harness.deps, {
        threadId: thread.id,
        sourceTurnSeq: first,
      });
      const second = seedFinishedTurn(harness, {
        threadId: thread.id,
        turnId: "turn-2",
        text: "Same result.",
      });
      await runSpaceThreadSummary(harness.deps, {
        threadId: thread.id,
        sourceTurnSeq: second,
      });

      expect(fake.completeCalls).toHaveLength(1);
      expect(readSummary(harness, thread.id)?.sourceTurnSeq).toBe(first);

      seedFinishedTurn(harness, {
        threadId: thread.id,
        turnId: "turn-3",
        text: "Different result.",
      });
      await runSpaceThreadSummary(harness.deps, {
        threadId: thread.id,
        sourceTurnSeq: second + 10,
      });
      expect(fake.completeCalls).toHaveLength(2);
    });
  });

  it("does not let an older turn overwrite a newer summary", async () => {
    await withTestHarness(async (harness) => {
      const replies = ["Newer summary.", "Older summary."];
      let call = 0;
      registerFakeAiService(harness.deps.aiServices, {
        complete: async () => replies[call++] ?? "",
      });
      const space = seedSpace(harness, "Alpha");
      const thread = setupSpaceThread(harness, space.id);
      seedFinishedTurn(harness, {
        threadId: thread.id,
        turnId: "turn-1",
        text: "First output.",
      });

      await runSpaceThreadSummary(harness.deps, {
        threadId: thread.id,
        sourceTurnSeq: 20,
      });
      seedFinishedTurn(harness, {
        threadId: thread.id,
        turnId: "turn-2",
        text: "Second output.",
      });
      await runSpaceThreadSummary(harness.deps, {
        threadId: thread.id,
        sourceTurnSeq: 10,
      });

      expect(readSummary(harness, thread.id)).toMatchObject({
        summary: "Newer summary.",
        sourceTurnSeq: 20,
      });
    });
  });

  it("does not call the AI for a thread without a Space or without a final reply", async () => {
    await withTestHarness(async (harness) => {
      const fake = registerFakeAiService(harness.deps.aiServices);
      const space = seedSpace(harness, "Alpha");
      const loose = setupSpaceThread(harness, null);
      const silent = setupSpaceThread(harness, space.id);

      const looseSequence = await completeTurn(harness, {
        threadId: loose.id,
        turnId: "turn-1",
        text: "Result.",
      });
      await runSpaceThreadSummary(harness.deps, {
        threadId: loose.id,
        sourceTurnSeq: looseSequence,
      });
      const silentSequence = await completeTurn(harness, {
        threadId: silent.id,
        turnId: "turn-1",
        text: null,
      });
      await runSpaceThreadSummary(harness.deps, {
        threadId: silent.id,
        sourceTurnSeq: silentSequence,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(fake.completeCalls).toEqual([]);
      expect(readSummary(harness, loose.id)).toBeNull();
      expect(readSummary(harness, silent.id)).toBeNull();
    });
  });

  it("logs and skips when the service fails, without throwing", async () => {
    await withTestHarness(async (harness) => {
      registerFakeAiService(harness.deps.aiServices, {
        complete: async () => {
          throw new Error("upstream down");
        },
      });
      const space = seedSpace(harness, "Alpha");
      const thread = setupSpaceThread(harness, space.id);
      const sequence = seedFinishedTurn(harness, {
        threadId: thread.id,
        turnId: "turn-1",
        text: "Result.",
      });

      await expect(
        runSpaceThreadSummary(harness.deps, {
          threadId: thread.id,
          sourceTurnSeq: sequence,
        }),
      ).resolves.toBeUndefined();
      expect(readSummary(harness, thread.id)).toBeNull();
    });
  });

  describe("a job in flight", () => {
    async function startGatedJob(
      harness: TestAppHarness,
      spaceId: string,
    ) {
      const hold = gate();
      const fake = registerFakeAiService(harness.deps.aiServices, {
        complete: async () => {
          await hold.opened;
          return "Late summary.";
        },
      });
      const thread = setupSpaceThread(harness, spaceId);
      const sequence = seedFinishedTurn(harness, {
        threadId: thread.id,
        turnId: "turn-1",
        text: "Result.",
      });
      const job = runSpaceThreadSummary(harness.deps, {
        threadId: thread.id,
        sourceTurnSeq: sequence,
      });
      await expect.poll(() => fake.completeCalls.length).toBe(1);
      return { thread, job, release: hold.release };
    }

    it("writes no row when the thread moves to another Space", async () => {
      await withTestHarness(async (harness) => {
        const space = seedSpace(harness, "Alpha");
        const other = seedSpace(harness, "Beta");
        const { thread, job, release } = await startGatedJob(
          harness,
          space.id,
        );

        updateThread(harness.db, noopNotifier, thread.id, {
          spaceId: other.id,
        });
        release();
        await job;

        expect(readSummary(harness, thread.id)).toBeNull();
      });
    });

    it("writes no row when the thread leaves its Space", async () => {
      await withTestHarness(async (harness) => {
        const space = seedSpace(harness, "Alpha");
        const { thread, job, release } = await startGatedJob(
          harness,
          space.id,
        );

        updateThread(harness.db, noopNotifier, thread.id, { spaceId: null });
        release();
        await job;

        expect(readSummary(harness, thread.id)).toBeNull();
      });
    });

    it("writes no row when the Space is deleted", async () => {
      await withTestHarness(async (harness) => {
        const space = seedSpace(harness, "Alpha");
        const { thread, job, release } = await startGatedJob(
          harness,
          space.id,
        );

        deleteSpace(harness.db, noopNotifier, { id: space.id });
        release();
        await job;

        expect(readSummary(harness, thread.id)).toBeNull();
      });
    });

    it("finishes without an error when the thread is deleted", async () => {
      await withTestHarness(async (harness) => {
        const space = seedSpace(harness, "Alpha");
        const { thread, job, release } = await startGatedJob(
          harness,
          space.id,
        );

        expect(deleteThread(harness.db, noopNotifier, thread.id)).toBe(true);
        release();
        await expect(job).resolves.toBeUndefined();

        expect(readSummary(harness, thread.id)).toBeNull();
      });
    });
  });
});
