import { join } from "node:path";
import { groupHostDaemonEvents } from "@bb/host-daemon-contract";
import type { HostDaemonEventEnvelope } from "@bb/host-daemon-contract";
import { threadScope } from "@bb/domain";
import type { ThreadEvent } from "@bb/domain";
import {
  assembleRecordedEvents,
  COMMITTED_RECORDINGS_ROOT,
  createBridgeDeltaEventCollector,
  readBridgeRecording,
  withCurrentBridgeLane,
} from "@bb/provider-bridge-protocol/testing";
import { listEvents } from "@bb/db/testing";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "./seed.js";
import { internalAuthHeaders } from "./commands.js";
import type { TestAppHarness } from "./test-app.js";

export interface RecordedProviderFixture {
  cells: readonly RecordedCellFixture[];
  providerId: string;
}

export interface RecordedCellFixture {
  cell: string;
  expectedItemTypes: readonly string[];
  expectedTypes: readonly string[];
}

export const RECORDED_PROVIDER_FIXTURES: readonly RecordedProviderFixture[] = [
  {
    providerId: "codex",
    cells: [
      {
        cell: "turn-tools",
        expectedItemTypes: ["agentMessage", "commandExecution", "fileChange"],
        expectedTypes: [
          "item/agentMessage/delta",
          "provider/rateLimits/updated",
          "thread/contextWindowUsage/updated",
          "thread/tokenUsage/updated",
        ],
      },
      {
        cell: "compaction",
        expectedItemTypes: ["contextCompaction", "reasoning"],
        expectedTypes: ["thread/extensionState/updated"],
      },
      {
        cell: "plan-mode",
        expectedItemTypes: ["agentMessage", "reasoning"],
        expectedTypes: ["item/agentMessage/delta"],
      },
      {
        cell: "subagent",
        expectedItemTypes: ["commandExecution", "delegation", "toolCall"],
        expectedTypes: ["turn/completed"],
      },
      {
        cell: "web-search",
        expectedItemTypes: ["reasoning", "webSearch"],
        expectedTypes: ["item/completed"],
      },
      {
        cell: "auth-failure",
        expectedItemTypes: [],
        expectedTypes: ["provider/error", "provider/warning", "turn/completed"],
      },
    ],
  },
  {
    providerId: "claude-code",
    cells: [
      {
        cell: "turn-tools",
        expectedItemTypes: ["commandExecution"],
        expectedTypes: [
          "thread/contextWindowUsage/updated",
          "thread/tokenUsage/updated",
        ],
      },
      {
        cell: "compaction",
        expectedItemTypes: ["contextCompaction"],
        expectedTypes: ["provider/unhandled", "thread/compacted"],
      },
      {
        cell: "plan-mode",
        expectedItemTypes: ["fileChange", "fileRead", "reasoning", "toolCall"],
        expectedTypes: ["item/reasoning/textDelta"],
      },
      {
        cell: "subagent",
        expectedItemTypes: ["backgroundTask", "delegation"],
        expectedTypes: [
          "item/backgroundTask/completed",
          "item/backgroundTask/progress",
        ],
      },
      {
        cell: "web-search",
        expectedItemTypes: ["toolCall", "webFetch"],
        expectedTypes: ["item/completed"],
      },
      {
        cell: "approval-allow",
        expectedItemTypes: ["commandExecution"],
        expectedTypes: ["turn/completed"],
      },
    ],
  },
  {
    providerId: "pi",
    cells: [
      {
        cell: "turn-tools",
        expectedItemTypes: ["commandExecution", "fileChange", "toolCall"],
        expectedTypes: ["item/commandExecution/outputDelta"],
      },
      {
        cell: "compaction",
        expectedItemTypes: ["contextCompaction", "reasoning"],
        expectedTypes: [
          "item/commandExecution/outputDelta",
          "item/reasoning/textDelta",
          "provider/unhandled",
          "provider/warning",
        ],
      },
      {
        cell: "subagent",
        expectedItemTypes: ["reasoning", "toolCall"],
        expectedTypes: ["item/reasoning/textDelta"],
      },
      {
        cell: "web-search",
        expectedItemTypes: ["commandExecution", "reasoning"],
        expectedTypes: ["item/commandExecution/outputDelta"],
      },
    ],
  },
  {
    providerId: "acp-cursor",
    cells: [
      {
        cell: "turn-tools",
        expectedItemTypes: [
          "commandExecution",
          "fileChange",
          "reasoning",
          "toolCall",
        ],
        expectedTypes: [
          "item/reasoning/textDelta",
          "thread/extensionState/updated",
          "thread/name/updated",
        ],
      },
      {
        cell: "subagent",
        expectedItemTypes: ["reasoning", "toolCall"],
        expectedTypes: ["item/reasoning/textDelta"],
      },
      {
        cell: "web-search",
        expectedItemTypes: ["commandExecution", "toolCall"],
        expectedTypes: ["item/completed"],
      },
      {
        cell: "approval-allow",
        expectedItemTypes: ["commandExecution", "reasoning"],
        expectedTypes: ["turn/completed"],
      },
    ],
  },
];

export function loadRecordedCellEvents(
  providerId: string,
  cell: string,
): ThreadEvent[] {
  const recording = withCurrentBridgeLane(
    readBridgeRecording(join(COMMITTED_RECORDINGS_ROOT, providerId, cell)),
  );
  const assembled = assembleRecordedEvents(
    recording,
    (id) => createBridgeDeltaEventCollector(id),
    providerId,
  );
  if (
    assembled.events.length === 0 ||
    assembled.grammarViolations.length > 0 ||
    assembled.invalidDeltas.length > 0
  ) {
    throw new Error(
      `Recording ${providerId}/${cell} did not assemble cleanly: ${String(assembled.events.length)} events, ${String(assembled.grammarViolations.length)} grammar violations, ${String(assembled.invalidDeltas.length)} invalid deltas.`,
    );
  }
  return assembled.events;
}

export interface RecordedThreadSeed {
  environmentId: string;
  projectId: string;
  storedEventTypes: string[];
  storedItemTypes: string[];
  threadId: string;
}

export interface RecordedHarnessContext {
  environmentId: string;
  projectId: string;
  sessionId: string;
}

export function seedRecordedHarnessContext(
  harness: TestAppHarness,
): RecordedHarnessContext {
  const { host, session } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
  });
  return {
    environmentId: environment.id,
    projectId: project.id,
    sessionId: session.id,
  };
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

export async function appendRecordedThread(
  harness: TestAppHarness,
  context: RecordedHarnessContext,
  args: { cell: string; providerId: string },
): Promise<RecordedThreadSeed> {
  const recorded = loadRecordedCellEvents(args.providerId, args.cell);
  const thread = seedThread(harness.deps, {
    environmentId: context.environmentId,
    projectId: context.projectId,
    providerId: args.providerId,
    status: "active",
  });
  const providerThreadId = `${args.providerId}-${args.cell}-session`;
  const identity: ThreadEvent = {
    providerThreadId,
    scope: threadScope(),
    threadId: thread.id,
    type: "thread/identity",
  };
  const hasIdentity = recorded.some(
    (event) => event.type === "thread/identity",
  );
  const envelopes: HostDaemonEventEnvelope[] = [
    ...(hasIdentity ? [] : [identity]),
    ...recorded.map((event) => ({
      ...event,
      providerThreadId,
      threadId: thread.id,
    })),
  ].map((event) => ({ event, threadId: thread.id }));
  for (const batch of chunk(envelopes, 100)) {
    const response = await harness.app.request("/internal/session/events", {
      method: "POST",
      headers: internalAuthHeaders(harness),
      body: JSON.stringify({
        eventGroups: groupHostDaemonEvents(batch),
        sessionId: context.sessionId,
      }),
    });
    if (response.status !== 200) {
      throw new Error(
        `Appending ${args.providerId}/${args.cell} returned ${String(response.status)}: ${await response.text()}`,
      );
    }
    const body = (await response.json()) as {
      deferredEvents: unknown[];
      rejectedEvents: unknown[];
    };
    if (body.rejectedEvents.length > 0 || body.deferredEvents.length > 0) {
      throw new Error(
        `Appending ${args.providerId}/${args.cell} rejected or deferred events: ${JSON.stringify(body).slice(0, 600)}`,
      );
    }
  }
  const stored = listEvents(harness.db, { threadId: thread.id });
  const itemTypes = new Set<string>();
  for (const row of stored) {
    const data: unknown = JSON.parse(row.data);
    if (
      typeof data === "object" &&
      data !== null &&
      "item" in data &&
      typeof data.item === "object" &&
      data.item !== null &&
      "type" in data.item &&
      typeof data.item.type === "string"
    ) {
      itemTypes.add(data.item.type);
    }
  }
  return {
    environmentId: context.environmentId,
    projectId: context.projectId,
    storedEventTypes: [...new Set(stored.map((row) => row.type))].sort(),
    storedItemTypes: [...itemTypes].sort(),
    threadId: thread.id,
  };
}
