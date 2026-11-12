import { eq } from "drizzle-orm";
import {
  coldThreadArchives,
  events,
  getStoredProviderSession,
  getThread,
  insertEvents,
  projectAttachments,
  retainedEventOutputs,
  projectAttachmentThreads,
  promptHistoryEntries,
  threadSpendCursor,
  threadSpendDaily,
  type DbConnection,
} from "@bb/db";
import { turnScope } from "@bb/domain";
import { createBbSdk } from "@bb/sdk/core";
import { createHttpTransport } from "@bb/sdk/node";
import type { ProviderRegistryService } from "../../src/services/providers/provider-registry.js";
import {
  TIMELINE_VARIANTS,
  buildAllRouteTimelinePages,
} from "../provider-corpus/corpus-harness.js";
import { buildSyntheticEvents } from "../provider-corpus/synthetic-thread.js";
import { markThreadArchived } from "./archived-thread.js";
import { seedEvent, seedThreadFixture, seedThreadIdentity } from "./seed.js";
import type { TestAppHarness } from "./test-app.js";

export interface ProviderShape {
  providerId: string;
  providerThreadId: string;
}

export const SUPPORTED_PROVIDER_SHAPES: readonly ProviderShape[] = [
  { providerId: "codex", providerThreadId: "codex-provider-thread" },
  { providerId: "claude-code", providerThreadId: "claude-session-0001" },
  { providerId: "pi", providerThreadId: "pi-session-0001" },
  { providerId: "acp-opencode", providerThreadId: "acp-session-0001" },
];

export interface ProviderHistoryFixture {
  environmentId: string;
  projectId: string;
  threadId: string;
}

export function seedProviderHistory(
  harness: TestAppHarness,
  args: ProviderShape & { minimumEvents: number },
): ProviderHistoryFixture {
  const { environment, project, thread } = seedThreadFixture(harness, {
    thread: { providerId: args.providerId },
  });
  seedThreadIdentity(harness.deps, {
    environmentId: environment.id,
    providerThreadId: args.providerThreadId,
    sequence: 1,
    threadId: thread.id,
  });
  const built = buildSyntheticEvents({
    minimumEvents: args.minimumEvents,
    providerThreadId: args.providerThreadId,
    threadId: thread.id,
  });
  const shifted = built.map((event) => ({
    ...event,
    environmentId: environment.id,
    sequence: event.sequence + 1,
  }));
  const inserted = insertEvents(harness.db, harness.hub, shifted);
  if (inserted.insertedCount !== shifted.length) {
    throw new Error(
      `Inserted ${inserted.insertedCount} of ${shifted.length} provider events.`,
    );
  }
  markThreadArchived(harness.db, thread.id);
  return {
    environmentId: environment.id,
    projectId: project.id,
    threadId: thread.id,
  };
}

export const LARGE_OUTPUT_MARKER = "large output line 0123456789";

export function seedLargeOutputs(
  harness: TestAppHarness,
  args: {
    commandOutputBytes: number;
    messageBytes: number;
    environmentId: string;
    providerThreadId: string;
    threadId: string;
  },
): number {
  const sequence =
    harness.db
      .select({ sequence: events.sequence })
      .from(events)
      .where(eq(events.threadId, args.threadId))
      .orderBy(events.sequence)
      .all()
      .at(-1)?.sequence ?? 0;
  const turnId = "turn-large-output";
  const base = {
    environmentId: args.environmentId,
    providerThreadId: args.providerThreadId,
    threadId: args.threadId,
  };
  const line = `${LARGE_OUTPUT_MARKER} abcdefghijklmnopqrstuvwxyz\n`;
  const output = line.repeat(Math.ceil(args.commandOutputBytes / line.length));
  const messageUnit = "permanent message text 0123456789 ";
  const message = messageUnit.repeat(
    Math.ceil(args.messageBytes / messageUnit.length),
  );
  seedEvent(harness.deps, {
    ...base,
    data: {},
    scope: turnScope(turnId),
    sequence: sequence + 1,
    type: "turn/started",
  });
  seedEvent(harness.deps, {
    ...base,
    data: {
      item: {
        approvalStatus: null,
        command: "cat big.log",
        cwd: "/workspace/project",
        id: "large-command",
        status: "pending",
        type: "commandExecution",
      },
    },
    scope: turnScope(turnId),
    sequence: sequence + 2,
    type: "item/started",
  });
  seedEvent(harness.deps, {
    ...base,
    data: {
      item: {
        aggregatedOutput: output,
        approvalStatus: null,
        command: "cat big.log",
        cwd: "/workspace/project",
        durationMs: 99,
        exitCode: 0,
        id: "large-command",
        status: "completed",
        type: "commandExecution",
      },
    },
    scope: turnScope(turnId),
    sequence: sequence + 3,
    type: "item/completed",
  });
  seedEvent(harness.deps, {
    ...base,
    data: {
      item: { id: "large-message", text: message, type: "agentMessage" },
    },
    scope: turnScope(turnId),
    sequence: sequence + 4,
    type: "item/completed",
  });
  seedEvent(harness.deps, {
    ...base,
    data: { status: "completed" },
    scope: turnScope(turnId),
    sequence: sequence + 5,
    type: "turn/completed",
  });
  return sequence + 5;
}

export function seedThreadSideTables(
  harness: TestAppHarness,
  args: { projectId: string; threadId: string },
): void {
  harness.db
    .insert(projectAttachments)
    .values({
      createdAt: 1,
      id: `attachment-${args.threadId}`,
      mimeType: "text/plain",
      originalName: "notes.txt",
      projectId: args.projectId,
      readyAt: 2,
      sizeBytes: 12,
      storedPath: `attachments/${args.threadId}/notes.txt`,
    })
    .run();
  harness.db
    .insert(projectAttachmentThreads)
    .values({
      attachmentId: `attachment-${args.threadId}`,
      threadId: args.threadId,
    })
    .run();
  harness.db
    .insert(promptHistoryEntries)
    .values({
      createdAt: 10,
      id: `prompt-${args.threadId}`,
      input: JSON.stringify([
        { mentions: [], text: "first prompt", type: "text" },
      ]),
      projectId: args.projectId,
      requestSequence: 2,
      scope: "thread",
      threadId: args.threadId,
    })
    .run();
  harness.db
    .insert(threadSpendDaily)
    .values({
      cachedInputTokens: 9_000,
      day: "2026-09-10",
      firstEventAt: 1,
      inputTokens: 1_000,
      lastEventAt: 2,
      model: "gpt-5",
      outputTokens: 500,
      providerId: "codex",
      reasoningOutputTokens: 100,
      threadId: args.threadId,
      totalTokens: 10_500,
      turns: 3,
      weightedUnits: 12.5,
    })
    .run();
  harness.db
    .insert(threadSpendCursor)
    .values({
      firstSequence: 1,
      historyComplete: 1,
      lastModel: "gpt-5",
      lastSequence: 5,
      lastTotalTokens: 10_500,
      lastTurnId: "turn-1",
      providerThreadId: "spend-provider",
      threadId: args.threadId,
    })
    .run();
}

export function readSideTables(db: DbConnection, threadId: string) {
  return {
    attachments: db
      .select()
      .from(projectAttachmentThreads)
      .where(eq(projectAttachmentThreads.threadId, threadId))
      .all(),
    promptHistory: db
      .select()
      .from(promptHistoryEntries)
      .where(eq(promptHistoryEntries.threadId, threadId))
      .all(),
    providerSession: getStoredProviderSession(db, threadId),
    spendCursor: db
      .select()
      .from(threadSpendCursor)
      .where(eq(threadSpendCursor.threadId, threadId))
      .all(),
    spendDaily: db
      .select()
      .from(threadSpendDaily)
      .where(eq(threadSpendDaily.threadId, threadId))
      .all(),
  };
}

export function readRetainedOutputs(db: DbConnection, threadId: string) {
  return db
    .select({
      eventId: retainedEventOutputs.eventId,
      expiresAt: retainedEventOutputs.expiresAt,
      outputPath: retainedEventOutputs.outputPath,
      value: retainedEventOutputs.value,
    })
    .from(retainedEventOutputs)
    .innerJoin(events, eq(events.id, retainedEventOutputs.eventId))
    .where(eq(events.threadId, threadId))
    .orderBy(retainedEventOutputs.eventId)
    .all();
}

export function readStoredEvents(db: DbConnection, threadId: string) {
  return db
    .select()
    .from(events)
    .where(eq(events.threadId, threadId))
    .orderBy(events.sequence)
    .all();
}

export function readArchiveRow(db: DbConnection, threadId: string) {
  return db
    .select()
    .from(coldThreadArchives)
    .where(eq(coldThreadArchives.threadId, threadId))
    .get();
}

interface RouteReply {
  body: unknown;
  status: number;
}

async function readRoute(
  harness: TestAppHarness,
  path: string,
): Promise<RouteReply> {
  const response = await harness.app.request(path);
  const text = await response.text();
  return {
    body: text.length === 0 ? null : JSON.parse(text),
    status: response.status,
  };
}

function isEventRowList(value: unknown): value is { seq: number }[] {
  return Array.isArray(value);
}

async function readEventsRoute(
  harness: TestAppHarness,
  threadId: string,
): Promise<RouteReply[]> {
  const pages: RouteReply[] = [];
  let afterSeq = 0;
  for (;;) {
    const page = await readRoute(
      harness,
      `/api/v1/threads/${threadId}/events?afterSeq=${afterSeq}&limit=100`,
    );
    pages.push(page);
    if (!isEventRowList(page.body) || page.body.length === 0) {
      return pages;
    }
    afterSeq = Math.max(...page.body.map((row) => row.seq));
  }
}

export interface HistoryCapture {
  context: RouteReply;
  eventPages: RouteReply[];
  messages: RouteReply[];
  outlineAll: RouteReply;
  outlineAssistant: RouteReply;
  outlineUser: RouteReply;
  output: RouteReply;
  promptHistoryCliJson: string;
  storedEvents: ReturnType<typeof readStoredEvents>;
  timelineNested: RouteReply;
  timelinePages: unknown[];
  timelineRoute: RouteReply;
}

export function createHarnessSdk(harness: TestAppHarness) {
  return createBbSdk({
    transport: createHttpTransport({
      baseUrl: "http://localhost",
      fetch: async (input, init) => harness.app.fetch(new Request(input, init)),
      runtime: "node",
    }),
  });
}

export async function captureHistory(
  harness: TestAppHarness,
  args: { registry: ProviderRegistryService; threadId: string },
): Promise<HistoryCapture> {
  const thread = getThread(harness.db, args.threadId);
  if (thread === null || thread === undefined) {
    throw new Error(`Missing thread ${args.threadId}.`);
  }
  const base = `/api/v1/threads/${args.threadId}`;
  const storedEvents = readStoredEvents(harness.db, args.threadId);
  const messageSequences = storedEvents
    .filter(
      (row) =>
        row.type === "client/turn/requested" ||
        (row.type === "item/completed" && row.itemKind === "agentMessage"),
    )
    .map((row) => row.sequence);
  const messages: RouteReply[] = [];
  for (const sequence of messageSequences) {
    messages.push(
      await readRoute(harness, `${base}/messages/${sequence}?before=1&after=1`),
    );
  }
  const sdk = createHarnessSdk(harness);
  const promptHistory = await sdk.threads.promptHistory({
    threadId: args.threadId,
  });
  return {
    context: await readRoute(harness, `${base}/context`),
    eventPages: await readEventsRoute(harness, args.threadId),
    messages,
    outlineAll: await readRoute(harness, `${base}/conversation-outline`),
    outlineAssistant: await readRoute(
      harness,
      `${base}/conversation-outline?role=assistant`,
    ),
    outlineUser: await readRoute(
      harness,
      `${base}/conversation-outline?role=user`,
    ),
    output: await readRoute(harness, `${base}/output`),
    promptHistoryCliJson: JSON.stringify(promptHistory, null, 2),
    storedEvents,
    timelineNested: await readRoute(
      harness,
      `${base}/timeline?includeNestedRows=true`,
    ),
    timelinePages: TIMELINE_VARIANTS.map((variant) =>
      buildAllRouteTimelinePages({
        db: harness.db,
        registry: args.registry,
        thread,
        variant,
      }).map((page) => page.response),
    ),
    timelineRoute: await readRoute(harness, `${base}/timeline`),
  };
}

export function expectCapturePopulated(capture: HistoryCapture): void {
  const reads: [string, RouteReply][] = [
    ["context", capture.context],
    ["outline", capture.outlineAll],
    ["assistant outline", capture.outlineAssistant],
    ["user outline", capture.outlineUser],
    ["output", capture.output],
    ["nested timeline", capture.timelineNested],
    ["timeline", capture.timelineRoute],
    ...capture.messages.map((read): [string, RouteReply] => ["message", read]),
    ...capture.eventPages.map((read): [string, RouteReply] => ["events", read]),
  ];
  for (const [name, read] of reads) {
    if (read.status !== 200) {
      throw new Error(
        `Expected a 200 ${name} read, got ${read.status}: ${JSON.stringify(read.body)}`,
      );
    }
  }
  const outline = capture.outlineAll.body as { items: unknown[] };
  const timeline = capture.timelineRoute.body as { rows: unknown[] };
  const firstEvents = capture.eventPages[0]?.body as unknown[];
  if (
    outline.items.length === 0 ||
    timeline.rows.length === 0 ||
    firstEvents.length === 0 ||
    capture.messages.length === 0 ||
    capture.timelinePages.length === 0 ||
    !capture.promptHistoryCliJson.includes("first prompt")
  ) {
    throw new Error("The captured history is empty.");
  }
}

export function expectRecordedCapturePopulated(capture: HistoryCapture): void {
  const reads: [string, RouteReply][] = [
    ["context", capture.context],
    ["outline", capture.outlineAll],
    ["assistant outline", capture.outlineAssistant],
    ["user outline", capture.outlineUser],
    ["output", capture.output],
    ["nested timeline", capture.timelineNested],
    ["timeline", capture.timelineRoute],
    ...capture.eventPages.map((read): [string, RouteReply] => ["events", read]),
  ];
  for (const [name, read] of reads) {
    if (read.status !== 200) {
      throw new Error(
        `Expected a 200 ${name} read, got ${read.status}: ${JSON.stringify(read.body)}`,
      );
    }
  }
  for (const read of capture.messages) {
    const hidden =
      read.status === 404 &&
      JSON.stringify(read.body).includes("message_not_found");
    if (read.status !== 200 && !hidden) {
      throw new Error(
        `Expected a 200 or a hidden-message 404, got ${read.status}: ${JSON.stringify(read.body)}`,
      );
    }
  }
  const timeline = capture.timelineRoute.body as { rows: unknown[] };
  const firstEvents = capture.eventPages[0]?.body as unknown[];
  const hasAgentMessage = capture.storedEvents.some(
    (row) => row.type === "item/completed" && row.itemKind === "agentMessage",
  );
  if (
    timeline.rows.length === 0 ||
    firstEvents.length === 0 ||
    capture.timelinePages.length === 0 ||
    (hasAgentMessage && !capture.messages.some((read) => read.status === 200))
  ) {
    throw new Error("The captured history is empty.");
  }
}

export async function restoreThroughRoute(
  harness: TestAppHarness,
  threadId: string,
): Promise<void> {
  const pending = await harness.app.request(
    `/api/v1/threads/${threadId}/events`,
  );
  if (pending.status !== 503) {
    throw new Error(
      `Expected a retryable restore answer, got ${pending.status}.`,
    );
  }
  const state = await harness.deps.coldStorage.waitForHistory(threadId);
  if (state.state !== "ready") {
    throw new Error(`Restore ended in state ${state.state}.`);
  }
}
