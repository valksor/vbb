import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getPendingInteraction, getThread } from "@bb/db";
import { threadScope, turnScope } from "@bb/domain";
import { groupHostDaemonEvents } from "@bb/host-daemon-contract";
import {
  internalAuthHeaders,
  listQueuedThreadCommands,
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import {
  PLUGIN_TOOL_CALL_AWAITING_USER_RESULT_TEXT,
  requirePluginToolCallRegistry,
} from "../../src/services/plugins/plugin-tool-calls.js";
import {
  disconnectImportedDaemonSessions,
  handleHostRemoved,
  handleHostSessionOpened,
} from "../../src/internal/session-owner-side-effects.js";
import { archiveThreadAndChildren } from "../../src/services/threads/thread-archive.js";
import { ensureThreadIsNotAwaitingUserInteraction } from "../../src/services/threads/thread-send.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedSession,
  seedThread,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

function seedIdleProviderThread(harness: TestAppHarness, value: number) {
  const { host, session } = seedHostSession(harness.deps, {
    id: `host-detached-tool-${value}`,
  });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: `/tmp/detached-tool-${value}`,
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
    path: `/tmp/detached-tool-${value}`,
    status: "ready",
  });
  const thread = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    status: "idle",
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: environment.id,
    providerThreadId: `provider-detached-tool-${value}`,
    threadId: thread.id,
  });
  return { session, thread };
}

async function writeInputPlugin(rootPath: string): Promise<string> {
  const pluginPath = join(rootPath, "bb-plugin-held-input");
  await mkdir(pluginPath, { recursive: true });
  await writeFile(
    join(pluginPath, "package.json"),
    JSON.stringify({
      name: "bb-plugin-held-input",
      version: "0.1.0",
      bb: {
        name: "Held input fixture",
        description: "Held input fixture.",
        branding: { icon: "MessageQuestion" },
        server: "./server.ts",
      },
    }),
  );
  await writeFile(
    join(pluginPath, "server.ts"),
    `
      export default function plugin(bb: any) {
        for (const [name, experimental_holdToolCall] of [
          ["held_input", true],
          ["detached_input", false],
        ]) {
          bb.agents.registerTool({
            name,
            description: "Request input",
            parameters: { type: "object" },
            async execute(_input: unknown, ctx: any) {
              const result = await bb.ui.requestInput(
                {
                  threadId: ctx.threadId,
                  rendererId: "fixture-input",
                  title: "Input",
                  payload: {},
                },
                { signal: ctx.signal, experimental_holdToolCall },
              );
              return result.outcome === "submitted" ? "submitted" : "cancelled";
            },
          });
        }
      }
    `,
  );
  return pluginPath;
}

describe("plugin tool calls that outlive their round trip", () => {
  it("keeps held requestInput calls open while default forms still detach", async () => {
    await withTestHarness(async (harness) => {
      const fixturePath = await mkdtemp(join(tmpdir(), "bb-held-input-"));
      try {
        const pluginPath = await writeInputPlugin(fixturePath);
        await harness.pluginService.installPath(pluginPath);
        const { session, thread } = seedIdleProviderThread(harness, 4);
        seedTurnStarted(harness.deps, {
          threadId: thread.id,
          turnId: "turn-held-input",
          providerThreadId: "provider-held-input",
        });

        let heldBodySettled = false;
        const heldResult = Promise.resolve(
          harness.app.request("/internal/session/tool-call", {
            method: "POST",
            headers: internalAuthHeaders(harness),
            body: JSON.stringify({
              sessionId: session.id,
              threadId: thread.id,
              providerThreadId: "provider-held-input",
              turnId: "turn-held-input",
              callId: "held-call",
              tool: "held_input",
            }),
          }),
        )
          .then((response) => response.json())
          .then((result) => {
            heldBodySettled = true;
            return result;
          });
        await vi.waitFor(() =>
          expect(
            harness.deps.pendingInteractions.listPendingThreadInteractions(
              thread.id,
            ),
          ).toHaveLength(1),
        );
        const [held] =
          harness.deps.pendingInteractions.listPendingThreadInteractions(
            thread.id,
          );
        expect(held?.turnId).toBe("turn-held-input");
        await Promise.resolve();
        expect(heldBodySettled).toBe(false);

        const submitHeld = await harness.app.request(
          `/api/v1/threads/${thread.id}/interactions/${held!.id}/respond`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ value: "answer" }),
          },
        );
        expect(submitHeld.status).toBe(200);
        await expect(heldResult).resolves.toMatchObject({ success: true });

        const detachedResponse = await harness.app.request(
          "/internal/session/tool-call",
          {
            method: "POST",
            headers: internalAuthHeaders(harness),
            body: JSON.stringify({
              sessionId: session.id,
              threadId: thread.id,
              providerThreadId: "provider-held-input",
              turnId: "turn-held-input",
              callId: "detached-call",
              tool: "detached_input",
            }),
          },
        );
        await expect(detachedResponse.json()).resolves.toMatchObject({
          success: true,
          contentItems: [
            {
              text: PLUGIN_TOOL_CALL_AWAITING_USER_RESULT_TEXT,
              type: "inputText",
            },
          ],
        });
        const [detached] =
          harness.deps.pendingInteractions.listPendingThreadInteractions(
            thread.id,
          );
        expect(detached?.turnId).toBeNull();
        harness.deps.pendingInteractions.cancelPluginInteraction({
          interactionId: detached!.id,
          threadId: thread.id,
          reason: "user",
        });
      } finally {
        await rm(fixturePath, { recursive: true, force: true });
      }
    });
  });
});

const APP_SURFACE_HEADER = "x-bb-app-surface";

interface DetachPluginGlobals {
  __detachPendingEvents?: unknown[];
  __detachDescribeGate?: Promise<void>;
  __detachDescribeCalls?: number;
}

const detachGlobals = globalThis as DetachPluginGlobals;

async function writeDetachPlugin(rootPath: string): Promise<string> {
  const pluginPath = join(rootPath, "bb-plugin-detach-input");
  await mkdir(pluginPath, { recursive: true });
  await writeFile(
    join(pluginPath, "package.json"),
    JSON.stringify({
      name: "bb-plugin-detach-input",
      version: "0.1.0",
      bb: {
        name: "Detach input fixture",
        description: "Detach input fixture.",
        branding: { icon: "MessageQuestion" },
        server: "./server.ts",
      },
    }),
  );
  await writeFile(
    join(pluginPath, "server.ts"),
    `
      export default function plugin(bb: any) {
        bb.events.on("interaction.pending", (payload: any) => {
          (globalThis as any).__detachPendingEvents.push(payload);
        });
        const tools: Array<[string, Record<string, boolean>]> = [
          ["detach_form", {
            experimental_holdToolCall: true,
            experimental_requireAppAnswer: true,
            experimental_detachOnAbort: true,
          }],
          ["hold_form", {
            experimental_holdToolCall: true,
            experimental_requireAppAnswer: true,
          }],
          ["plain_form", {}],
        ];
        for (const [name, options] of tools) {
          bb.agents.registerTool({
            name,
            description: "Request input",
            parameters: { type: "object" },
            async execute(input: any, ctx: any) {
              const result = await bb.ui.requestInput(
                {
                  threadId: ctx.threadId,
                  rendererId: "fixture-input",
                  title: "Input",
                  payload: {},
                  describeSubmission: async () => {
                    const g = globalThis as any;
                    g.__detachDescribeCalls = (g.__detachDescribeCalls ?? 0) + 1;
                    await g.__detachDescribeGate;
                    return { title: "Answered" };
                  },
                  ...(input?.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
                },
                { signal: ctx.signal, ...options },
              );
              return result.outcome === "submitted"
                ? "answer: " + JSON.stringify(result.value)
                : "closed (" + result.reason + ")";
            },
          });
        }
        bb.agents.registerTool({
          name: "chain_form",
          description: "Two forms in one call",
          parameters: { type: "object" },
          async execute(_input: unknown, ctx: any) {
            const first = await bb.ui.requestInput(
              {
                threadId: ctx.threadId,
                rendererId: "fixture-input",
                title: "First",
                payload: {},
              },
              {
                signal: ctx.signal,
                experimental_holdToolCall: true,
                experimental_requireAppAnswer: true,
                experimental_detachOnAbort: true,
              },
            );
            if (first.outcome !== "submitted") return "first closed";
            const second = await bb.ui.requestInput(
              {
                threadId: ctx.threadId,
                rendererId: "fixture-input",
                title: "Second",
                payload: {},
              },
              {
                signal: ctx.signal,
                experimental_holdToolCall: true,
                experimental_requireAppAnswer: true,
              },
            );
            return second.outcome === "submitted"
              ? "second answered"
              : "second closed (" + second.reason + ")";
          },
        });
        bb.agents.registerTool({
          name: "bad_option",
          description: "Detach without hold",
          parameters: { type: "object" },
          async execute(_input: unknown, ctx: any) {
            try {
              await bb.ui.requestInput(
                {
                  threadId: ctx.threadId,
                  rendererId: "fixture-input",
                  title: "Input",
                  payload: {},
                },
                { signal: ctx.signal, experimental_detachOnAbort: true },
              );
              return "opened";
            } catch (error) {
              return "rejected: " + (error as Error).message;
            }
          },
        });
      }
    `,
  );
  return pluginPath;
}

async function withDetachFixture(
  run: (args: {
    harness: TestAppHarness;
    pluginId: string;
    session: ReturnType<typeof seedHostSession>["session"];
    host: ReturnType<typeof seedHostSession>["host"];
    thread: ReturnType<typeof seedActiveThread>["thread"];
    startTool: (args: StartToolArgs) => StartedTool;
  }) => Promise<void>,
): Promise<void> {
  detachGlobals.__detachPendingEvents = [];
  await withTestHarness(async (harness) => {
    const fixturePath = await mkdtemp(join(tmpdir(), "bb-detach-input-"));
    try {
      const entry = await harness.pluginService.installPath(
        await writeDetachPlugin(fixturePath),
      );
      const { host, session, thread } = seedActiveThread(harness);
      await run({
        harness,
        pluginId: entry.id,
        session,
        host,
        thread,
        startTool: (args) => startTool(harness, session, thread.id, args),
      });
    } finally {
      delete detachGlobals.__detachPendingEvents;
      delete detachGlobals.__detachDescribeGate;
      delete detachGlobals.__detachDescribeCalls;
      await rm(fixturePath, { recursive: true, force: true });
    }
  });
}

function seedActiveThread(harness: TestAppHarness) {
  const { host, session } = seedHostSession(harness.deps, {
    id: "host-detach-form",
  });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: "/tmp/detach-form",
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
    path: "/tmp/detach-form",
    status: "ready",
  });
  const thread = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    status: "active",
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: environment.id,
    providerThreadId: "provider-detach-form",
    threadId: thread.id,
  });
  seedTurnStarted(harness.deps, {
    threadId: thread.id,
    turnId: "turn-1",
    providerThreadId: "provider-detach-form",
  });
  return { host, session, thread, environment };
}

interface StartToolArgs {
  tool: string;
  callId?: string;
  arguments?: Record<string, unknown>;
}

interface StartedTool {
  abort: () => void;
  response: Promise<Record<string, unknown> | null>;
}

function startTool(
  harness: TestAppHarness,
  session: { id: string },
  threadId: string,
  args: StartToolArgs,
): StartedTool {
  const controller = new AbortController();
  const response = Promise.resolve(
    harness.app.request("/internal/session/tool-call", {
      method: "POST",
      headers: internalAuthHeaders(harness),
      signal: controller.signal,
      body: JSON.stringify({
        sessionId: session.id,
        threadId,
        providerThreadId: "provider-detach-form",
        turnId: "turn-1",
        callId: args.callId ?? `call-${args.tool}`,
        tool: args.tool,
        ...(args.arguments === undefined ? {} : { arguments: args.arguments }),
      }),
    }),
  )
    .then((result) => result.json() as Promise<Record<string, unknown>>)
    .catch(() => null);
  return { abort: () => controller.abort(), response };
}

async function waitForPendingForm(harness: TestAppHarness, threadId: string) {
  await vi.waitFor(() =>
    expect(
      harness.deps.pendingInteractions.listPendingThreadInteractions(threadId),
    ).toHaveLength(1),
  );
  return harness.deps.pendingInteractions.listPendingThreadInteractions(
    threadId,
  )[0]!;
}

function respondToForm(
  harness: TestAppHarness,
  args: { threadId: string; interactionId: string; surface?: string },
) {
  return harness.app.request(
    `/api/v1/threads/${args.threadId}/interactions/${args.interactionId}/respond`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(args.surface === undefined
          ? {}
          : { [APP_SURFACE_HEADER]: args.surface }),
      },
      body: JSON.stringify({ value: "go" }),
    },
  );
}

async function postEvents(
  harness: TestAppHarness,
  sessionId: string,
  threadId: string,
  event: { kind: "turn-completed"; turnId: string } | { kind: "provider-exit" },
) {
  const envelope =
    event.kind === "turn-completed"
      ? {
          threadId,
          event: {
            type: "turn/completed" as const,
            threadId,
            scope: turnScope(event.turnId),
            status: "completed" as const,
            providerThreadId: "provider-detach-form",
          },
        }
      : {
          threadId,
          event: {
            type: "system/error" as const,
            threadId,
            scope: threadScope(),
            code: "provider_process_exited" as const,
            message: "Provider process exited",
          },
        };
  const response = await harness.app.request("/internal/session/events", {
    method: "POST",
    headers: internalAuthHeaders(harness),
    body: JSON.stringify({
      sessionId,
      eventGroups: groupHostDaemonEvents([envelope]),
    }),
  });
  expect(response.status).toBe(200);
}

function formStatus(harness: TestAppHarness, interactionId: string) {
  const row = getPendingInteraction(harness.db, interactionId);
  return row === null
    ? null
    : { status: row.status, turnId: row.turnId, reason: row.statusReason };
}

type DetachFixture = Parameters<Parameters<typeof withDetachFixture>[0]>[0];

async function waitForToolCallsToSettle(): Promise<void> {
  await vi.waitFor(() => expect(requirePluginToolCallRegistry().size).toBe(0));
}

async function waitForFormState(
  harness: TestAppHarness,
  interactionId: string,
  expected: { status: string; turnId?: string | null; reason?: string | null },
): Promise<void> {
  await vi.waitFor(() =>
    expect(formStatus(harness, interactionId)).toMatchObject(expected),
  );
}

async function waitForThreadStatus(
  harness: TestAppHarness,
  threadId: string,
  status: string,
): Promise<void> {
  await vi.waitFor(() =>
    expect(getThread(harness.db, threadId)?.status).toBe(status),
  );
}

function deliveredToolResults(harness: TestAppHarness, threadId: string) {
  return listQueuedThreadCommands(harness, "turn.submit", threadId);
}

async function answerAndExpectDelivery(
  fixture: DetachFixture,
  interactionId: string,
) {
  expect(
    (
      await respondToForm(fixture.harness, {
        threadId: fixture.thread.id,
        interactionId,
        surface: "desktop",
      })
    ).status,
  ).toBe(200);
  await vi.waitFor(() =>
    expect(
      deliveredToolResults(fixture.harness, fixture.thread.id),
    ).toHaveLength(1),
  );
}

async function openHeld(fixture: DetachFixture, tool = "detach_form") {
  const call = fixture.startTool({ tool });
  const held = await waitForPendingForm(fixture.harness, fixture.thread.id);
  return { call, held };
}

async function openDetached(fixture: DetachFixture, tool = "detach_form") {
  const { call, held } = await openHeld(fixture, tool);
  call.abort();
  await call.response;
  await waitForFormState(fixture.harness, held.id, {
    status: "pending",
    turnId: null,
  });
  return held;
}

async function openOrdinaryForm(fixture: DetachFixture, callId: string) {
  const known = new Set(
    fixture.harness.deps.pendingInteractions
      .listPendingThreadInteractions(fixture.thread.id)
      .map((interaction) => interaction.id),
  );
  await fixture.startTool({ tool: "plain_form", callId }).response;
  await vi.waitFor(() =>
    expect(
      fixture.harness.deps.pendingInteractions
        .listPendingThreadInteractions(fixture.thread.id)
        .some((interaction) => !known.has(interaction.id)),
    ).toBe(true),
  );
  return fixture.harness.deps.pendingInteractions
    .listPendingThreadInteractions(fixture.thread.id)
    .find((interaction) => !known.has(interaction.id))!;
}

async function stopThread(
  fixture: DetachFixture,
  expectedIntent: "interrupt" | "release",
) {
  const stopped = fixture.harness.app.request(
    `/api/v1/threads/${fixture.thread.id}/stop`,
    { method: "POST" },
  );
  const command = await waitForQueuedCommand(
    fixture.harness,
    ({ command: queued }) =>
      queued.type === "thread.stop" && queued.threadId === fixture.thread.id,
  );
  expect(command.command).toMatchObject({ intent: expectedIntent });
  await reportQueuedCommandSuccess(fixture.harness, command, {
    providerCheckpointId: null,
  });
  await stopped;
}

describe("a held form whose tool call is aborted with experimental_detachOnAbort", () => {
  it("stays pending with no turn after the abort, does not block a send, and answers in a new turn", async () => {
    await withDetachFixture(
      async ({ harness, session, thread, startTool: start }) => {
        const call = start({ tool: "detach_form" });
        const held = await waitForPendingForm(harness, thread.id);
        expect(held.turnId).toBe("turn-1");
        expect(() =>
          ensureThreadIsNotAwaitingUserInteraction(harness.deps, thread.id),
        ).toThrow();

        call.abort();
        await call.response;
        await postEvents(harness, session.id, thread.id, {
          kind: "turn-completed",
          turnId: "turn-1",
        });
        await waitForThreadStatus(harness, thread.id, "idle");

        expect(formStatus(harness, held.id)).toMatchObject({
          status: "pending",
          turnId: null,
        });
        expect(() =>
          ensureThreadIsNotAwaitingUserInteraction(harness.deps, thread.id),
        ).not.toThrow();

        const refused = await respondToForm(harness, {
          threadId: thread.id,
          interactionId: held.id,
        });
        expect(refused.status).toBe(403);
        expect(formStatus(harness, held.id)?.status).toBe("pending");

        const answered = await respondToForm(harness, {
          threadId: thread.id,
          interactionId: held.id,
          surface: "desktop",
        });
        expect(answered.status).toBe(200);
        const resolution = getPendingInteraction(
          harness.db,
          held.id,
        )?.resolution;
        expect(resolution).toContain('"heldTurnId":"turn-1"');
        expect(resolution).toContain('"answeredVia":"app"');
        await vi.waitFor(() =>
          expect(deliveredToolResults(harness, thread.id)).toHaveLength(1),
        );
        expect(deliveredToolResults(harness, thread.id)[0]).toMatchObject({
          input: [
            expect.objectContaining({
              text: 'Your earlier detach_form tool call has finished. Its result:\n\nanswer: "go"',
            }),
          ],
        });
      },
    );
  });

  it("detaches the same way when turn/completed was processed before the abort arrived", async () => {
    await withDetachFixture(
      async ({ harness, session, thread, startTool: start }) => {
        const call = start({ tool: "detach_form" });
        const held = await waitForPendingForm(harness, thread.id);
        await postEvents(harness, session.id, thread.id, {
          kind: "turn-completed",
          turnId: "turn-1",
        });

        call.abort();
        await call.response;

        await waitForFormState(harness, held.id, {
          status: "pending",
          turnId: null,
        });
        expect(
          (
            await respondToForm(harness, {
              threadId: thread.id,
              interactionId: held.id,
              surface: "web",
            })
          ).status,
        ).toBe(200);
        await vi.waitFor(() =>
          expect(deliveredToolResults(harness, thread.id)).toHaveLength(1),
        );
      },
    );
  });

  it("still resolves and delivers when the abort lands while the answer awaits describeSubmission", async () => {
    await withDetachFixture(
      async ({ harness, session, thread, startTool: start }) => {
        const call = start({ tool: "detach_form" });
        const held = await waitForPendingForm(harness, thread.id);
        let release!: () => void;
        detachGlobals.__detachDescribeGate = new Promise<void>((resolve) => {
          release = resolve;
        });

        const answered = respondToForm(harness, {
          threadId: thread.id,
          interactionId: held.id,
          surface: "desktop",
        });
        await vi.waitFor(() =>
          expect(detachGlobals.__detachDescribeCalls).toBe(1),
        );
        call.abort();
        await call.response;
        await postEvents(harness, session.id, thread.id, {
          kind: "turn-completed",
          turnId: "turn-1",
        });
        release();

        expect((await answered).status).toBe(200);
        expect(
          getPendingInteraction(harness.db, held.id)?.resolution,
        ).toContain('"heldTurnId":"turn-1"');
        await vi.waitFor(() =>
          expect(deliveredToolResults(harness, thread.id)).toHaveLength(1),
        );
      },
    );
  });

  it("does not fire a second interaction.pending for the detach event", async () => {
    await withDetachFixture(async (fixture) => {
      const held = await openDetached(fixture);
      await vi.waitFor(() =>
        expect(detachGlobals.__detachPendingEvents).toHaveLength(1),
      );

      await answerAndExpectDelivery(fixture, held.id);

      expect(detachGlobals.__detachPendingEvents).toHaveLength(1);
    });
  });

  it("rejects the option without a hold", async () => {
    await withDetachFixture(async ({ startTool: start }) => {
      const result = await start({ tool: "bad_option" }).response;
      expect(JSON.stringify(result)).toContain(
        "rejected: ui.requestInput experimental_detachOnAbort requires experimental_holdToolCall",
      );
    });
  });
});

describe("detached forms against the events that must not close them", () => {
  it("survives a provider process exit", async () => {
    await withDetachFixture(async (fixture) => {
      const held = await openDetached(fixture);

      await postEvents(fixture.harness, fixture.session.id, fixture.thread.id, {
        kind: "provider-exit",
      });
      const stop = await waitForQueuedCommand(
        fixture.harness,
        ({ command }) =>
          command.type === "thread.stop" &&
          command.threadId === fixture.thread.id,
      );
      await reportQueuedCommandSuccess(fixture.harness, stop, {
        providerCheckpointId: null,
      });
      await waitForThreadStatus(fixture.harness, fixture.thread.id, "error");

      expect(formStatus(fixture.harness, held.id)?.status).toBe("pending");
      await answerAndExpectDelivery(fixture, held.id);
    });
  });

  it("closes an ordinary non-held form on provider exit", async () => {
    await withDetachFixture(async (fixture) => {
      const form = await openOrdinaryForm(fixture, "plain-exit");

      await postEvents(fixture.harness, fixture.session.id, fixture.thread.id, {
        kind: "provider-exit",
      });

      expect(formStatus(fixture.harness, form.id)?.status).toBe("interrupted");
    });
  });

  it("survives a host daemon restart, and an ordinary form is interrupted by it", async () => {
    await withDetachFixture(async (fixture) => {
      const held = await openDetached(fixture);
      const plain = await openOrdinaryForm(fixture, "plain-restart");

      await handleHostSessionOpened(fixture.harness.deps, {
        activeThreads: [],
        openThreadWork: [],
        turnCommandThreadIds: [],
        undeliveredEventThreadIds: [],
        hostId: fixture.host.id,
        openedSession: seedSession(fixture.harness.deps, fixture.host.id, {
          instanceId: "instance-restarted",
        }),
        previousSession: fixture.session,
      });

      expect(formStatus(fixture.harness, held.id)?.status).toBe("pending");
      expect(formStatus(fixture.harness, plain.id)?.status).toBe("interrupted");
      await answerAndExpectDelivery(fixture, held.id);
    });
  });

  it("survives the idle-thread release a reaped provider session leads to, and an ordinary form does not", async () => {
    await withDetachFixture(async (fixture) => {
      const held = await openDetached(fixture);
      await postEvents(fixture.harness, fixture.session.id, fixture.thread.id, {
        kind: "turn-completed",
        turnId: "turn-1",
      });
      await waitForThreadStatus(fixture.harness, fixture.thread.id, "idle");
      const plain = await openOrdinaryForm(fixture, "plain-release");

      await stopThread(fixture, "release");

      expect(formStatus(fixture.harness, held.id)?.status).toBe("pending");
      expect(formStatus(fixture.harness, plain.id)?.status).toBe("interrupted");
      await answerAndExpectDelivery(fixture, held.id);
    });
  });

  it("survives a user stop of a later turn and still delivers a later app answer, while an ordinary form is interrupted", async () => {
    await withDetachFixture(async (fixture) => {
      const held = await openDetached(fixture);
      const plain = await openOrdinaryForm(fixture, "plain-stop");

      await stopThread(fixture, "interrupt");

      expect(formStatus(fixture.harness, held.id)?.status).toBe("pending");
      expect(formStatus(fixture.harness, plain.id)?.status).toBe("interrupted");
      await answerAndExpectDelivery(fixture, held.id);
    });
  });

  it("closes a held form that was never opted in on a user stop", async () => {
    await withDetachFixture(async (fixture) => {
      const { call, held } = await openHeld(fixture, "hold_form");

      await stopThread(fixture, "interrupt");
      await call.response;

      expect(formStatus(fixture.harness, held.id)?.status).toBe("interrupted");
    });
  });
});

describe("detaching does not depend on the order of the abort and the stop", () => {
  async function expectSurvivesThenDelivers(
    fixture: DetachFixture,
    call: { abort: () => void; response: Promise<unknown> },
    interactionId: string,
  ) {
    await call.response;
    await waitForFormState(fixture.harness, interactionId, {
      status: "pending",
      turnId: null,
    });
    call.abort();
    expect(formStatus(fixture.harness, interactionId)).toMatchObject({
      status: "pending",
      turnId: null,
    });
    expect(requirePluginToolCallRegistry().size).toBe(1);
    await answerAndExpectDelivery(fixture, interactionId);
  }

  it("(a) a stop result before the round-trip abort detaches the form", async () => {
    await withDetachFixture(async (fixture) => {
      const { call, held } = await openHeld(fixture);

      await stopThread(fixture, "interrupt");

      await expectSurvivesThenDelivers(fixture, call, held.id);
    });
  });

  it("(b) the round-trip abort before the stop result keeps the form", async () => {
    await withDetachFixture(async (fixture) => {
      const { call, held } = await openHeld(fixture);
      call.abort();
      await call.response;
      await waitForFormState(fixture.harness, held.id, {
        status: "pending",
        turnId: null,
      });

      await stopThread(fixture, "interrupt");

      expect(formStatus(fixture.harness, held.id)).toMatchObject({
        status: "pending",
        turnId: null,
      });
      expect(requirePluginToolCallRegistry().size).toBe(1);
      await answerAndExpectDelivery(fixture, held.id);
    });
  });

  it("(c) a provider exit before the round-trip abort detaches the form", async () => {
    await withDetachFixture(async (fixture) => {
      const { call, held } = await openHeld(fixture);

      await postEvents(fixture.harness, fixture.session.id, fixture.thread.id, {
        kind: "provider-exit",
      });
      const stop = await waitForQueuedCommand(
        fixture.harness,
        ({ command }) =>
          command.type === "thread.stop" &&
          command.threadId === fixture.thread.id,
      );
      await reportQueuedCommandSuccess(fixture.harness, stop, {
        providerCheckpointId: null,
      });

      await expectSurvivesThenDelivers(fixture, call, held.id);
    });
  });

  it("(d) a host-loss settle before the round-trip abort detaches the form", async () => {
    await withDetachFixture(async (fixture) => {
      const { call, held } = await openHeld(fixture);

      disconnectImportedDaemonSessions(fixture.harness.deps, {
        sessions: [{ hostId: fixture.host.id, id: fixture.session.id }],
      });
      seedSession(fixture.harness.deps, fixture.host.id, {
        instanceId: "instance-reconnected",
      });

      await expectSurvivesThenDelivers(fixture, call, held.id);
    });
  });

  it("(e) a host daemon restart before the round-trip abort detaches the form", async () => {
    await withDetachFixture(async (fixture) => {
      const { call, held } = await openHeld(fixture);

      await handleHostSessionOpened(fixture.harness.deps, {
        activeThreads: [],
        openThreadWork: [],
        turnCommandThreadIds: [],
        undeliveredEventThreadIds: [],
        hostId: fixture.host.id,
        openedSession: seedSession(fixture.harness.deps, fixture.host.id, {
          instanceId: "instance-restarted-first",
        }),
        previousSession: fixture.session,
      });

      await expectSurvivesThenDelivers(fixture, call, held.id);
    });
  });
});

describe("closing a detached form", () => {
  it("closes on thread delete and delivers nothing", async () => {
    await withDetachFixture(async (fixture) => {
      const held = await openDetached(fixture);

      const deleted = await fixture.harness.app.request(
        `/api/v1/threads/${fixture.thread.id}`,
        {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ childThreadsConfirmed: true }),
        },
      );
      expect(deleted.status).toBeLessThan(300);
      await waitForToolCallsToSettle();

      expect(formStatus(fixture.harness, held.id)).toMatchObject({
        status: "interrupted",
        reason: "thread-deleted",
      });
      expect(
        deliveredToolResults(fixture.harness, fixture.thread.id),
      ).toHaveLength(0);
    });
  });

  it("closes a held form that was not yet detached on thread delete", async () => {
    await withDetachFixture(async (fixture) => {
      const { call, held } = await openHeld(fixture);

      const deleted = await fixture.harness.app.request(
        `/api/v1/threads/${fixture.thread.id}`,
        {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ childThreadsConfirmed: true }),
        },
      );
      expect(deleted.status).toBeLessThan(300);
      await call.response;

      expect(formStatus(fixture.harness, held.id)).toMatchObject({
        status: "interrupted",
        reason: "thread-deleted",
      });
    });
  });

  it("closes on plugin dispose and delivers nothing", async () => {
    await withDetachFixture(async (fixture) => {
      const held = await openDetached(fixture);

      await fixture.harness.pluginService.remove(fixture.pluginId);
      await waitForToolCallsToSettle();

      expect(formStatus(fixture.harness, held.id)).toMatchObject({
        status: "interrupted",
        reason: "plugin-disposed",
      });
      expect(
        deliveredToolResults(fixture.harness, fixture.thread.id),
      ).toHaveLength(0);
    });
  });

  it("closes on machine removal of an idle thread and delivers nothing", async () => {
    await withDetachFixture(async (fixture) => {
      const held = await openDetached(fixture);
      await postEvents(fixture.harness, fixture.session.id, fixture.thread.id, {
        kind: "turn-completed",
        turnId: "turn-1",
      });
      await waitForThreadStatus(fixture.harness, fixture.thread.id, "idle");

      handleHostRemoved(fixture.harness.deps, {
        hostId: fixture.host.id,
        sessionId: fixture.session.id,
      });
      await waitForToolCallsToSettle();

      expect(formStatus(fixture.harness, held.id)?.status).toBe("interrupted");
      expect(
        deliveredToolResults(fixture.harness, fixture.thread.id),
      ).toHaveLength(0);
    });
  });
});

describe("archiving a thread closes its detached forms", () => {
  async function archiveAndExpectClosed(
    fixture: DetachFixture,
    interactionId: string,
  ) {
    const thread = getThread(fixture.harness.db, fixture.thread.id)!;

    archiveThreadAndChildren(fixture.harness.deps, { parentThread: thread });
    await waitForToolCallsToSettle();

    expect(
      getThread(fixture.harness.db, fixture.thread.id)?.archivedAt,
    ).not.toBe(null);
    expect(formStatus(fixture.harness, interactionId)).toMatchObject({
      status: "interrupted",
      reason: "Thread archived",
    });
    expect(
      (
        await respondToForm(fixture.harness, {
          threadId: fixture.thread.id,
          interactionId,
          surface: "desktop",
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      deliveredToolResults(fixture.harness, fixture.thread.id),
    ).toHaveLength(0);
  }

  it("closes the form of an active thread and starts no turn", async () => {
    await withDetachFixture(async (fixture) => {
      const held = await openDetached(fixture);
      expect(getThread(fixture.harness.db, fixture.thread.id)?.status).toBe(
        "active",
      );

      await archiveAndExpectClosed(fixture, held.id);
    });
  });

  it("closes the form of an idle thread and starts no turn", async () => {
    await withDetachFixture(async (fixture) => {
      const held = await openDetached(fixture);
      await postEvents(fixture.harness, fixture.session.id, fixture.thread.id, {
        kind: "turn-completed",
        turnId: "turn-1",
      });
      await waitForThreadStatus(fixture.harness, fixture.thread.id, "idle");

      await archiveAndExpectClosed(fixture, held.id);
    });
  });

  it("closes a held opted-in form that was not yet detached", async () => {
    await withDetachFixture(async (fixture) => {
      const { call, held } = await openHeld(fixture);

      archiveThreadAndChildren(fixture.harness.deps, {
        parentThread: getThread(fixture.harness.db, fixture.thread.id)!,
      });
      await call.response;

      expect(formStatus(fixture.harness, held.id)?.status).toBe("interrupted");
    });
  });
});

describe("cancel and every other close after a detach wake no one", () => {
  it("drops the result of a Cancel after detach and logs it", async () => {
    await withDetachFixture(async (fixture) => {
      const { harness, thread } = fixture;
      const info = vi.spyOn(harness.deps.logger, "info");
      const held = await openDetached(fixture);

      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId: held.id,
        threadId: thread.id,
        reason: "user",
      });
      await vi.waitFor(() =>
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId: thread.id,
            interactionId: held.id,
            reason: "user",
          }),
          expect.stringContaining("Dropped a detached plugin tool result"),
        ),
      );

      expect(formStatus(harness, held.id)?.status).toBe("interrupted");
      expect(deliveredToolResults(harness, thread.id)).toHaveLength(0);
      info.mockRestore();
    });
  });

  it("drops the result of a timeout after detach, and a later Cancel does nothing more", async () => {
    await withDetachFixture(async (fixture) => {
      const { harness, thread, startTool: start } = fixture;
      const info = vi.spyOn(harness.deps.logger, "info");
      const call = start({
        tool: "detach_form",
        arguments: { timeoutMs: 400 },
      });
      const held = await waitForPendingForm(harness, thread.id);
      call.abort();
      await call.response;

      await vi.waitFor(() =>
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({
            interactionId: held.id,
            reason: "timeout",
          }),
          expect.stringContaining("Dropped a detached plugin tool result"),
        ),
      );

      expect(formStatus(harness, held.id)?.reason).toBe("timeout");
      expect(deliveredToolResults(harness, thread.id)).toHaveLength(0);
      expect(() =>
        harness.deps.pendingInteractions.cancelPluginInteraction({
          interactionId: held.id,
          threadId: thread.id,
          reason: "user",
        }),
      ).toThrow();
      expect(deliveredToolResults(harness, thread.id)).toHaveLength(0);
      info.mockRestore();
    });
  });

  it("still returns the cancel result in the same turn when a held form is cancelled before the abort", async () => {
    await withDetachFixture(async ({ harness, thread, startTool: start }) => {
      const call = start({ tool: "detach_form" });
      const held = await waitForPendingForm(harness, thread.id);

      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId: held.id,
        threadId: thread.id,
        reason: "user",
      });

      await expect(call.response).resolves.toMatchObject({
        success: true,
        contentItems: [{ type: "inputText", text: "closed (user)" }],
      });
      expect(deliveredToolResults(harness, thread.id)).toHaveLength(0);
    });
  });

  it("still delivers a Cancel on a detached call whose form did not opt in", async () => {
    await withDetachFixture(async ({ harness, thread, startTool: start }) => {
      const call = start({ tool: "plain_form" });
      await call.response;
      const form = await waitForPendingForm(harness, thread.id);

      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId: form.id,
        threadId: thread.id,
        reason: "user",
      });

      await vi.waitFor(() =>
        expect(deliveredToolResults(harness, thread.id)).toHaveLength(1),
      );
      expect(deliveredToolResults(harness, thread.id)[0]).toMatchObject({
        input: [
          expect.objectContaining({
            text: expect.stringContaining("closed (user)"),
          }),
        ],
      });
    });
  });
});

describe("a new form from an already detached call", () => {
  it("does not bind the active turn, survives a stop, and delivers nothing on cancel", async () => {
    await withDetachFixture(async (fixture) => {
      const { harness, thread } = fixture;
      const { call, held: first } = await openHeld(fixture, "chain_form");
      call.abort();
      await call.response;
      await waitForFormState(harness, first.id, {
        status: "pending",
        turnId: null,
      });

      expect(
        (
          await respondToForm(harness, {
            threadId: thread.id,
            interactionId: first.id,
            surface: "desktop",
          })
        ).status,
      ).toBe(200);
      await vi.waitFor(() =>
        expect(
          harness.deps.pendingInteractions
            .listPendingThreadInteractions(thread.id)
            .map((interaction) => interaction.id),
        ).not.toContain(first.id),
      );
      const second = await waitForPendingForm(harness, thread.id);
      expect(getThread(harness.db, thread.id)?.status).toBe("active");

      expect(formStatus(harness, second.id)).toMatchObject({
        status: "pending",
        turnId: null,
      });
      expect(() =>
        ensureThreadIsNotAwaitingUserInteraction(harness.deps, thread.id),
      ).not.toThrow();

      await stopThread(fixture, "interrupt");
      expect(formStatus(harness, second.id)?.status).toBe("pending");

      const queuedBefore = deliveredToolResults(harness, thread.id).length;
      harness.deps.pendingInteractions.cancelPluginInteraction({
        interactionId: second.id,
        threadId: thread.id,
        reason: "user",
      });
      await waitForToolCallsToSettle();
      expect(deliveredToolResults(harness, thread.id)).toHaveLength(
        queuedBefore,
      );
    });
  });
});

describe("controls: the option does not change calls that never opted in", () => {
  it("still interrupts a held form with request-aborted when the option is absent", async () => {
    await withDetachFixture(async (fixture) => {
      const { call, held } = await openHeld(fixture, "hold_form");

      call.abort();
      await call.response;
      await waitForFormState(fixture.harness, held.id, {
        status: "interrupted",
        reason: "request-aborted",
      });

      await waitForToolCallsToSettle();
      expect(
        deliveredToolResults(fixture.harness, fixture.thread.id),
      ).toHaveLength(0);
    });
  });

  it("still interrupts the form when the option is set but the thread has no active turn", async () => {
    await withDetachFixture(
      async ({ harness, session, thread, startTool: start }) => {
        await postEvents(harness, session.id, thread.id, {
          kind: "turn-completed",
          turnId: "turn-1",
        });
        await waitForThreadStatus(harness, thread.id, "idle");
        const call = start({ tool: "detach_form" });
        const form = await waitForPendingForm(harness, thread.id);
        expect(form.turnId).toBeNull();

        call.abort();
        await call.response;
        await waitForFormState(harness, form.id, {
          status: "interrupted",
          reason: "request-aborted",
        });

        expect(
          getPendingInteraction(harness.db, form.id)?.resolution,
        ).toBeNull();
      },
    );
  });
});
