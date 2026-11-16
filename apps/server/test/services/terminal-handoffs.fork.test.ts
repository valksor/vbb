import { describe, expect, it, vi } from "vitest";
import {
  acquireWorkQuiesceLease,
  transitionWorkQuiescePhase,
  releaseWorkQuiesceLease,
  createPendingInteraction,
  getPendingInteraction,
  listQueuedThreadMessages,
  threads,
  updateTerminalHandoffPayload,
} from "@bb/db";
import { eq } from "drizzle-orm";
import { hostDaemonOnlineRpcResponseMessageSchema } from "@bb/host-daemon-contract";
import { createDeferredPromise } from "@bb/test-helpers";
import {
  createTerminalHandoff,
  getTerminalHandoff,
  launchTerminalHandoff,
  resolveTerminalHandoff,
} from "../../src/services/terminals/terminal-handoffs.fork.js";
import { PendingInteractionLifecycle } from "../../src/services/interactions/pending-interactions.js";
import { requestThreadStop } from "../../src/services/threads/thread-lifecycle.js";
import {
  seedEnvironment,
  seedHost,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";
import { createCommandApprovalPayload } from "../helpers/pending-interactions.js";

const command = {
  command: "printf '%s\\n' \"$HOME\"\necho 'done'",
  cwd: "/tmp",
  language: "sh" as const,
  reason: "interactive input",
};
const source = { callId: "call-1", turnId: "turn-1" };
const terminal = {
  id: "terminal",
  label: "Terminal",
  kind: "terminal",
  capabilities: {
    openDirectory: true,
    openFile: true,
    openFileAtLine: false,
    runCommand: true,
  },
};

describe("terminal handoff service", () => {
  it("binds the host and deduplicates only the same originating turn and call", async () => {
    await withTestHarness(async ({ deps, db }) => {
      const { host } = seedHostSession(deps);
      const { project } = seedProjectWithSource(deps, { hostId: host.id });
      const environment = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const identity = { threadId: thread.id, callerThreadId: thread.id };
      const first = createTerminalHandoff(deps, {
        ...identity,
        ...command,
        source,
      });
      expect(first.payload).toMatchObject({
        ...command,
        environmentId: environment.id,
        hostId: host.id,
        source,
      });
      expect(
        createTerminalHandoff(deps, { ...identity, ...command, source }).id,
      ).toBe(first.id);
      expect(() =>
        createTerminalHandoff(deps, {
          ...identity,
          ...command,
          command: "echo other",
          source,
        }),
      ).toThrow("This tool call already requested a different command.");
      expect(
        createTerminalHandoff(deps, {
          ...identity,
          ...command,
          source: { ...source, turnId: "turn-2" },
        }).id,
      ).not.toBe(first.id);
      expect(() =>
        getTerminalHandoff(deps, {
          ...identity,
          callerThreadId: "other",
          id: first.id,
        }),
      ).toThrow("The terminal handoff does not belong to this thread.");
      const otherHost = seedHost(deps);
      const changedEnvironment = seedEnvironment(deps, {
        hostId: otherHost.id,
        projectId: project.id,
      });
      db.update(threads)
        .set({ environmentId: changedEnvironment.id })
        .where(eq(threads.id, thread.id))
        .run();
      expect(() =>
        createTerminalHandoff(deps, { ...identity, ...command, source }),
      ).toThrow(
        "The thread environment changed. Create a new terminal handoff.",
      );
      db.update(threads)
        .set({ environmentId: environment.id })
        .where(eq(threads.id, thread.id))
        .run();
      expect(getPendingInteraction(db, first.id)?.turnId).toBeNull();
      expect(() =>
        createTerminalHandoff(deps, {
          ...identity,
          ...command,
          cwd: "relative",
          source: { ...source, callId: "new-call" },
        }),
      ).toThrow();
    });
  });

  it("claims one launch, keeps acknowledgement pending and resolves without a queue for user requests", async () => {
    await withTestHarness(async (harness) => {
      const { deps, hub, db } = harness;
      const { host } = seedHostSession(deps);
      const { project } = seedProjectWithSource(deps, { hostId: host.id });
      const environment = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const identity = { threadId: thread.id, callerThreadId: null };
      const handoff = createTerminalHandoff(deps, {
        ...identity,
        ...command,
        source: null,
      });
      const pending = createDeferredPromise<void>();
      const release = createDeferredPromise<void>();
      const rpc = vi
        .spyOn(hub, "requestHostOnlineRpc")
        .mockImplementation(async ({ message }) => {
          if (message.command.type === "host.terminal_handoff.launch") {
            pending.resolve();
            await release.promise;
          }
          return hostDaemonOnlineRpcResponseMessageSchema.parse({
            type: "host-rpc.response",
            requestId: message.requestId,
            commandType: message.command.type,
            ok: true,
            result:
              message.command.type === "host.terminal_handoff.targets"
                ? { enabled: true, targets: [terminal] }
                : { status: "acknowledged" },
          });
        });
      const first = launchTerminalHandoff(deps, {
        ...identity,
        id: handoff.id,
        again: false,
      });
      try {
        await pending.promise;
        await expect(
          launchTerminalHandoff(deps, {
            ...identity,
            id: handoff.id,
            again: false,
          }),
        ).rejects.toThrow("This command is already opening in a terminal.");
        await expect(
          resolveTerminalHandoff(deps, {
            ...identity,
            id: handoff.id,
            resolution: {
              kind: "terminal_command_outcome",
              outcome: "cancelled",
            },
          }),
        ).rejects.toThrow("This command is already opening in a terminal.");
      } finally {
        release.resolve();
      }
      const acknowledged = await first;
      expect(acknowledged.status).toBe("pending");
      expect(acknowledged.payload.launch.state).toBe("acknowledged");
      expect(
        rpc.mock.calls.filter(
          ([args]) =>
            args.message.command.type === "host.terminal_handoff.launch",
        ),
      ).toHaveLength(1);
      await expect(
        launchTerminalHandoff(deps, {
          ...identity,
          id: handoff.id,
          again: false,
        }),
      ).rejects.toThrow("This command may already have run. Run it again?");
      const resolution = {
        kind: "terminal_command_outcome" as const,
        outcome: "failed" as const,
        details: "user report",
      };
      expect(
        (
          await resolveTerminalHandoff(deps, {
            ...identity,
            id: handoff.id,
            resolution,
          })
        ).resolution,
      ).toEqual(resolution);
      expect(
        (
          await resolveTerminalHandoff(deps, {
            ...identity,
            id: handoff.id,
            resolution,
          })
        ).resolution,
      ).toEqual(resolution);
      expect(listQueuedThreadMessages(db, thread.id)).toHaveLength(0);
      rpc.mockRestore();
    });
  });

  it("preserves uncertain state after transport failure and restart", async () => {
    await withTestHarness(async ({ deps, hub, db }) => {
      const { host } = seedHostSession(deps);
      const { project } = seedProjectWithSource(deps, { hostId: host.id });
      const environment = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const identity = { threadId: thread.id, callerThreadId: null };
      const handoff = createTerminalHandoff(deps, {
        ...identity,
        ...command,
        source: null,
      });
      const rpc = vi
        .spyOn(hub, "requestHostOnlineRpc")
        .mockImplementation(async ({ message }) => {
          if (message.command.type === "host.terminal_handoff.launch")
            throw new Error("connection lost");
          return hostDaemonOnlineRpcResponseMessageSchema.parse({
            type: "host-rpc.response",
            requestId: message.requestId,
            commandType: message.command.type,
            ok: true,
            result: { enabled: true, targets: [terminal] },
          });
        });
      await expect(
        launchTerminalHandoff(deps, {
          ...identity,
          id: handoff.id,
          again: false,
        }),
      ).rejects.toThrow(
        "BB could not confirm whether the command started. Check the terminal before running it again.",
      );
      const uncertain = getTerminalHandoff(deps, {
        ...identity,
        id: handoff.id,
      });
      expect(uncertain.payload.launch.state).toBe("uncertain");
      const row = getPendingInteraction(db, handoff.id)!;
      expect(
        updateTerminalHandoffPayload(db, {
          id: row.id,
          previousPayload: row.payload,
          payload: JSON.stringify({
            ...uncertain.payload,
            launch: { ...uncertain.payload.launch, state: "launching" },
          }),
        }),
      ).not.toBeNull();
      seedTurnStarted(deps, { threadId: thread.id, turnId: "mcp-turn" });
      const mcp = createPendingInteraction(db, {
        originKind: "core",
        threadId: thread.id,
        turnId: "mcp-turn",
        payload: JSON.stringify(createCommandApprovalPayload()),
      });
      new PendingInteractionLifecycle(deps).start();
      expect(
        getTerminalHandoff(deps, { ...identity, id: handoff.id }).payload.launch
          .state,
      ).toBe("uncertain");
      expect(getPendingInteraction(db, mcp.id)?.status).toBe("interrupted");
      expect(
        rpc.mock.calls.filter(
          ([args]) =>
            args.message.command.type === "host.terminal_handoff.launch",
        ),
      ).toHaveLength(1);
      await expect(
        launchTerminalHandoff(deps, {
          ...identity,
          id: handoff.id,
          again: false,
        }),
      ).rejects.toThrow("This command may already have run. Run it again?");
      rpc.mockImplementation(async ({ message }) =>
        hostDaemonOnlineRpcResponseMessageSchema.parse({
          type: "host-rpc.response",
          requestId: message.requestId,
          commandType: message.command.type,
          ok: true,
          result:
            message.command.type === "host.terminal_handoff.targets"
              ? { enabled: true, targets: [terminal] }
              : { status: "acknowledged" },
        }),
      );
      expect(
        (
          await launchTerminalHandoff(deps, {
            ...identity,
            id: handoff.id,
            again: true,
          })
        ).payload.launch.state,
      ).toBe("acknowledged");
      rpc.mockRestore();
    });
  });

  it.each([
    {
      enabled: false,
      targets: [terminal],
      message: "Command launching is disabled on the execution machine.",
    },
    {
      enabled: true,
      targets: [],
      message: "No supported terminal is available on the execution machine.",
    },
  ])(
    "leaves the request unattempted when target admission fails",
    async ({ enabled, targets, message }) => {
      await withTestHarness(async ({ deps, hub }) => {
        const { host } = seedHostSession(deps);
        const { project } = seedProjectWithSource(deps, { hostId: host.id });
        const environment = seedEnvironment(deps, {
          hostId: host.id,
          projectId: project.id,
        });
        const thread = seedThread(deps, {
          projectId: project.id,
          environmentId: environment.id,
        });
        const identity = { threadId: thread.id, callerThreadId: null };
        const handoff = createTerminalHandoff(deps, {
          ...identity,
          ...command,
          source: null,
        });
        const rpc = vi
          .spyOn(hub, "requestHostOnlineRpc")
          .mockImplementation(async ({ message: request }) =>
            hostDaemonOnlineRpcResponseMessageSchema.parse({
              type: "host-rpc.response",
              requestId: request.requestId,
              commandType: request.command.type,
              ok: true,
              result: { enabled, targets },
            }),
          );
        await expect(
          launchTerminalHandoff(deps, {
            ...identity,
            id: handoff.id,
            again: false,
          }),
        ).rejects.toThrow(message);
        expect(
          getTerminalHandoff(deps, { ...identity, id: handoff.id }).payload
            .launch.state,
        ).toBe("unattempted");
        expect(
          rpc.mock.calls.every(
            ([args]) =>
              args.message.command.type === "host.terminal_handoff.targets",
          ),
        ).toBe(true);
        rpc.mockRestore();
      });
    },
  );

  it("stores definite host rejection and allows retry", async () => {
    await withTestHarness(async ({ deps, hub }) => {
      const { host } = seedHostSession(deps);
      const { project } = seedProjectWithSource(deps, { hostId: host.id });
      const environment = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const identity = { threadId: thread.id, callerThreadId: null };
      const handoff = createTerminalHandoff(deps, {
        ...identity,
        ...command,
        source: null,
      });
      let rejected = true;
      const rpc = vi
        .spyOn(hub, "requestHostOnlineRpc")
        .mockImplementation(async ({ message }) =>
          hostDaemonOnlineRpcResponseMessageSchema.parse({
            type: "host-rpc.response",
            requestId: message.requestId,
            commandType: message.command.type,
            ok: true,
            result:
              message.command.type === "host.terminal_handoff.targets"
                ? { enabled: true, targets: [terminal] }
                : rejected
                  ? {
                      status: "rejected",
                      code: "path_not_found",
                      message: "missing",
                    }
                  : { status: "acknowledged" },
          }),
        );
      await expect(
        launchTerminalHandoff(deps, {
          ...identity,
          id: handoff.id,
          again: false,
        }),
      ).rejects.toMatchObject({
        body: { code: "path_not_found", message: "missing" },
      });
      expect(
        getTerminalHandoff(deps, { ...identity, id: handoff.id }).payload
          .launch,
      ).toMatchObject({
        state: "failed",
        errorCode: "path_not_found",
        errorMessage: "missing",
      });
      rejected = false;
      expect(
        (
          await launchTerminalHandoff(deps, {
            ...identity,
            id: handoff.id,
            again: false,
          })
        ).payload.launch.state,
      ).toBe("acknowledged");
      rpc.mockRestore();
    });
  });

  it("rolls back the outcome if its agent continuation cannot be queued", async () => {
    await withTestHarness(async ({ deps, db }) => {
      const { host } = seedHostSession(deps);
      const { project } = seedProjectWithSource(deps, { hostId: host.id });
      const environment = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const identity = { threadId: thread.id, callerThreadId: null };
      seedThreadRuntimeState(deps, {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "provider-rollback",
      });
      const handoff = createTerminalHandoff(deps, {
        ...identity,
        ...command,
        callerThreadId: thread.id,
        source,
      });
      db.$client.exec(
        "CREATE TRIGGER reject_handoff_queue BEFORE INSERT ON queued_thread_messages BEGIN SELECT RAISE(ABORT, 'test queue failure'); END",
      );
      await expect(
        resolveTerminalHandoff(deps, {
          ...identity,
          id: handoff.id,
          resolution: {
            kind: "terminal_command_outcome",
            outcome: "completed",
          },
        }),
      ).rejects.toThrow("test queue failure");
      expect(
        getTerminalHandoff(deps, { ...identity, id: handoff.id }).status,
      ).toBe("pending");
      expect(listQueuedThreadMessages(db, thread.id)).toHaveLength(0);
    });
  });

  it("queues one typed agent outcome and does not queue it again on replay", async () => {
    await withTestHarness(async ({ deps, db }) => {
      const { host } = seedHostSession(deps);
      const { project } = seedProjectWithSource(deps, { hostId: host.id });
      const environment = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(deps, {
        projectId: project.id,
        environmentId: environment.id,
        status: "stopping",
      });
      seedThreadRuntimeState(deps, {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "provider-queue",
      });
      const identity = { threadId: thread.id, callerThreadId: null };
      const handoff = createTerminalHandoff(deps, {
        ...identity,
        ...command,
        callerThreadId: thread.id,
        source,
      });
      const resolution = {
        kind: "terminal_command_outcome" as const,
        outcome: "failed" as const,
        details: "user detail",
      };
      await resolveTerminalHandoff(deps, {
        ...identity,
        id: handoff.id,
        resolution,
      });
      await resolveTerminalHandoff(deps, {
        ...identity,
        id: handoff.id,
        resolution,
      });
      const queued = listQueuedThreadMessages(db, thread.id);
      expect(queued).toHaveLength(1);
      const input = JSON.parse(queued[0]!.content);
      expect(JSON.parse(input[0].text.split("\n")[0])).toEqual({
        handoffId: handoff.id,
        ...resolution,
      });
      expect(JSON.parse(queued[0]!.systemNotice!)).toMatchObject({
        kind: "tool-result-delivered",
        subject: { kind: "tool-call", toolName: "bb_request_terminal_command" },
      });
      expect(JSON.stringify(queued[0])).toContain("user detail");
      expect(JSON.stringify(queued[0])).toContain(
        "The user reported this command outcome. Verify the requested effect before reporting success.",
      );
      expect(JSON.stringify(queued[0])).not.toContain("exitCode");
      new PendingInteractionLifecycle(deps).start();
      expect(listQueuedThreadMessages(db, thread.id)).toHaveLength(1);
    });
  });

  it("refuses host substitution, agent launch and outcomes, and archived continuation", async () => {
    await withTestHarness(async ({ deps, db, hub }) => {
      const { host } = seedHostSession(deps);
      const { host: otherHost } = seedHostSession(deps, { id: "host-other" });
      const { project } = seedProjectWithSource(deps, { hostId: host.id });
      const environment = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const other = seedEnvironment(deps, {
        hostId: otherHost.id,
        projectId: project.id,
      });
      const thread = seedThread(deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const identity = { threadId: thread.id, callerThreadId: null };
      const handoff = createTerminalHandoff(deps, {
        ...identity,
        ...command,
        callerThreadId: thread.id,
        source,
      });
      const resolution = {
        kind: "terminal_command_outcome" as const,
        outcome: "cancelled" as const,
      };
      await expect(
        launchTerminalHandoff(deps, {
          ...identity,
          callerThreadId: thread.id,
          id: handoff.id,
          again: false,
        }),
      ).rejects.toThrow("Only the user can launch this terminal handoff.");
      await expect(
        resolveTerminalHandoff(deps, {
          ...identity,
          callerThreadId: thread.id,
          id: handoff.id,
          resolution,
        }),
      ).rejects.toThrow("Only the user can report the command outcome.");
      db.update(threads)
        .set({ environmentId: other.id })
        .where(eq(threads.id, thread.id))
        .run();
      const rpc = vi.spyOn(hub, "requestHostOnlineRpc");
      await expect(
        launchTerminalHandoff(deps, {
          ...identity,
          id: handoff.id,
          again: false,
        }),
      ).rejects.toThrow(
        "The thread environment changed. Create a new terminal handoff.",
      );
      expect(rpc).not.toHaveBeenCalled();
      db.update(threads)
        .set({ archivedAt: Date.now() })
        .where(eq(threads.id, thread.id))
        .run();
      await expect(
        resolveTerminalHandoff(deps, {
          ...identity,
          id: handoff.id,
          resolution,
        }),
      ).rejects.toThrow();
      db.update(threads)
        .set({ archivedAt: null, deletedAt: Date.now() })
        .where(eq(threads.id, thread.id))
        .run();
      await expect(
        resolveTerminalHandoff(deps, {
          ...identity,
          id: handoff.id,
          resolution,
        }),
      ).rejects.toThrow();
      expect(listQueuedThreadMessages(db, thread.id)).toHaveLength(0);
      rpc.mockRestore();
    });
  });

  it("does not claim or launch when the execution host is disconnected", async () => {
    await withTestHarness(async ({ deps, hub }) => {
      const host = seedHost(deps);
      const { project } = seedProjectWithSource(deps, { hostId: host.id });
      const environment = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const identity = { threadId: thread.id, callerThreadId: null };
      const handoff = createTerminalHandoff(deps, {
        ...identity,
        ...command,
        source: null,
      });
      const rpc = vi.spyOn(hub, "requestHostOnlineRpc");
      await expect(
        launchTerminalHandoff(deps, {
          ...identity,
          id: handoff.id,
          again: false,
        }),
      ).rejects.toThrow(
        "The execution machine is disconnected. Reconnect it before running this command.",
      );
      expect(
        getTerminalHandoff(deps, { ...identity, id: handoff.id }).payload.launch
          .state,
      ).toBe("unattempted");
      expect(
        rpc.mock.calls.every(
          ([args]) =>
            args.hostId === host.id &&
            args.message.command.type === "host.terminal_handoff.targets",
        ),
      ).toBe(true);
      rpc.mockRestore();
    });
  });

  it("keeps detached requests on provider interruption and records uncertain state on explicit stop", async () => {
    await withTestHarness(async ({ deps, db }) => {
      const { host } = seedHostSession(deps);
      const { project } = seedProjectWithSource(deps, { hostId: host.id });
      const environment = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const identity = { threadId: thread.id, callerThreadId: null };
      const handoff = createTerminalHandoff(deps, {
        ...identity,
        ...command,
        source: null,
      });
      const row = getPendingInteraction(db, handoff.id)!;
      updateTerminalHandoffPayload(db, {
        id: row.id,
        previousPayload: row.payload,
        payload: JSON.stringify({
          ...handoff.payload,
          launch: {
            state: "launching",
            attemptId: "attempt",
            targetId: "terminal",
            targetLabel: "Terminal",
          },
        }),
      });
      deps.pendingInteractions.interruptPendingInteractionsForThreadIds({
        threadIds: [thread.id],
        reason: "provider exited",
      });
      expect(
        getTerminalHandoff(deps, { ...identity, id: handoff.id }).status,
      ).toBe("pending");
      requestThreadStop(deps, {
        threadId: thread.id,
        environmentId: environment.id,
        hostId: host.id,
        interruptionReason: "manual-stop",
      });
      const stopped = getTerminalHandoff(deps, { ...identity, id: handoff.id });
      expect(stopped.status).toBe("interrupted");
      expect(stopped.payload.launch.state).toBe("uncertain");
    });
  });
  it("rejects work admission after discovery and allows retry", async () => {
    await withTestHarness(async ({ deps, hub, db }) => {
      const { host } = seedHostSession(deps);
      const { project } = seedProjectWithSource(deps, { hostId: host.id });
      const environment = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const identity = { threadId: thread.id, callerThreadId: null };
      const handoff = createTerminalHandoff(deps, {
        ...identity,
        ...command,
        source: null,
      });
      const owner = { operationId: "maintenance", ownerSecretHash: "secret" };
      let closeAdmission = true;
      const rpc = vi
        .spyOn(hub, "requestHostOnlineRpc")
        .mockImplementation(async ({ message }) => {
          if (
            message.command.type === "host.terminal_handoff.targets" &&
            closeAdmission
          ) {
            const now = Date.now();
            expect(
              acquireWorkQuiesceLease(db, {
                ...owner,
                reason: "maintenance",
                now,
                expiresAt: now + 60000,
              }).kind,
            ).toBe("acquired");
          }
          return hostDaemonOnlineRpcResponseMessageSchema.parse({
            type: "host-rpc.response",
            requestId: message.requestId,
            commandType: message.command.type,
            ok: true,
            result:
              message.command.type === "host.terminal_handoff.targets"
                ? { enabled: true, targets: [terminal] }
                : { status: "acknowledged" },
          });
        });
      await expect(
        launchTerminalHandoff(deps, {
          ...identity,
          id: handoff.id,
          again: false,
        }),
      ).rejects.toMatchObject({ body: { code: "work_quiesced" } });
      expect(
        getTerminalHandoff(deps, { ...identity, id: handoff.id }).payload
          .launch,
      ).toMatchObject({ state: "failed", errorCode: "work_quiesced" });
      expect(
        rpc.mock.calls.filter(
          ([args]) =>
            args.message.command.type === "host.terminal_handoff.launch",
        ),
      ).toHaveLength(0);
      closeAdmission = false;
      transitionWorkQuiescePhase(db, {
        ...owner,
        expectedPhase: "draining",
        phase: "releasing",
        now: Date.now(),
      });
      expect(
        releaseWorkQuiesceLease(db, {
          ...owner,
          resolution: "completed",
          now: Date.now(),
        }),
      ).toBe(true);
      expect(
        (
          await launchTerminalHandoff(deps, {
            ...identity,
            id: handoff.id,
            again: false,
          })
        ).payload.launch.state,
      ).toBe("acknowledged");
      rpc.mockRestore();
    });
  });

  it("rejects an environment change during target discovery", async () => {
    await withTestHarness(async ({ deps, hub, db }) => {
      const { host } = seedHostSession(deps);
      const { project } = seedProjectWithSource(deps, { hostId: host.id });
      const environment = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const other = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/other-environment",
      });
      const thread = seedThread(deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const identity = { threadId: thread.id, callerThreadId: null };
      const handoff = createTerminalHandoff(deps, {
        ...identity,
        ...command,
        source: null,
      });
      const rpc = vi
        .spyOn(hub, "requestHostOnlineRpc")
        .mockImplementation(async ({ message }) => {
          db.update(threads)
            .set({ environmentId: other.id })
            .where(eq(threads.id, thread.id))
            .run();
          return hostDaemonOnlineRpcResponseMessageSchema.parse({
            type: "host-rpc.response",
            requestId: message.requestId,
            commandType: message.command.type,
            ok: true,
            result: { enabled: true, targets: [terminal] },
          });
        });
      await expect(
        launchTerminalHandoff(deps, {
          ...identity,
          id: handoff.id,
          again: false,
        }),
      ).rejects.toThrow(
        "The thread environment changed. Create a new terminal handoff.",
      );
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(
        getTerminalHandoff(deps, { ...identity, id: handoff.id }).payload.launch
          .state,
      ).toBe("unattempted");
      rpc.mockRestore();
    });
  });

  it("rolls back outcome and agent queue when lifecycle insertion fails", async () => {
    await withTestHarness(async ({ deps, db }) => {
      const { host } = seedHostSession(deps);
      const { project } = seedProjectWithSource(deps, { hostId: host.id });
      const environment = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      seedThreadRuntimeState(deps, {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "provider-event-rollback",
      });
      const identity = { threadId: thread.id, callerThreadId: null };
      const handoff = createTerminalHandoff(deps, {
        ...identity,
        ...command,
        callerThreadId: thread.id,
        source,
      });
      db.$client.exec(
        "CREATE TRIGGER reject_handoff_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'test event failure'); END",
      );
      await expect(
        resolveTerminalHandoff(deps, {
          ...identity,
          id: handoff.id,
          resolution: {
            kind: "terminal_command_outcome",
            outcome: "completed",
          },
        }),
      ).rejects.toMatchObject({ cause: { message: "test event failure" } });
      expect(
        getTerminalHandoff(deps, { ...identity, id: handoff.id }).status,
      ).toBe("pending");
      expect(listQueuedThreadMessages(db, thread.id)).toHaveLength(0);
    });
  });
});
