import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { changedMessageSchema, type ThreadChangedMessage } from "@bb/domain";
import {
  archiveThread,
  getSessionById,
  getThread,
  markThreadDeleted,
} from "@bb/db";
import { HOST_RECONNECT_GRACE_MS } from "../../src/constants.js";
import { describe, expect, it, vi } from "vitest";
import {
  handleDaemonSocketClosed,
  handleHostRemoved,
} from "../../src/internal/session-owner-side-effects.js";
import { createMockHubSocket } from "../helpers/mock-hub-socket.js";
import { registerHostRpcResponder } from "../helpers/host-rpc.js";
import { onDaemonSocketOpen } from "../../src/ws/daemon-protocol.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedSession,
  seedThread,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

interface HostThreadsFixture {
  activeThreadId: string;
  environmentId: string;
  hostId: string;
  idleThreadId: string;
  projectId: string;
  sessionId: string;
}

function seedHostThreadsFixture(
  harness: TestAppHarness,
  value: number,
): HostThreadsFixture {
  const { host, session } = seedHostSession(harness.deps, {
    id: `host-runtime-status-${value}`,
  });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: `/tmp/runtime-status-${value}`,
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
    path: `/tmp/runtime-status-${value}`,
    status: "ready",
  });
  const activeThread = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    status: "active",
  });
  const idleThread = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    status: "idle",
  });
  return {
    activeThreadId: activeThread.id,
    environmentId: environment.id,
    hostId: host.id,
    idleThreadId: idleThread.id,
    projectId: project.id,
    sessionId: session.id,
  };
}

function seedHostThreads(
  harness: TestAppHarness,
  args: {
    count: number;
    fixture: Pick<HostThreadsFixture, "environmentId" | "projectId">;
    status: "active" | "idle";
  },
): string[] {
  return Array.from(
    { length: args.count },
    () =>
      seedThread(harness.deps, {
        projectId: args.fixture.projectId,
        environmentId: args.fixture.environmentId,
        status: args.status,
      }).id,
  );
}

async function prepareActiveMcpSession(
  harness: TestAppHarness,
  fixture: HostThreadsFixture,
) {
  await writeFile(
    join(harness.config.dataDir, "mcp.json"),
    JSON.stringify({
      mcpServers: { fixture: { command: "fixture" } },
    }),
  );
  registerHostRpcResponder(harness, {
    hostId: fixture.hostId,
    sessionId: fixture.sessionId,
    handle(request) {
      switch (request.command.type) {
        case "mcp.session.prepare":
          return {
            ok: true,
            result: {
              status: "ready",
              session: {
                binding: {
                  sessionId: "mcp-runtime-status-session",
                  snapshotHash: request.command.snapshotHash,
                },
                catalogs: [],
              },
            },
          };
        case "mcp.session.dispose":
          return { ok: true, result: { disposed: true } };
        default:
          throw new Error(`Unexpected MCP command ${request.command.type}`);
      }
    },
  });
  const prepared = await harness.deps.mcpSessions.prepare(harness.deps, {
    contributedEnv: [],
    environmentId: fixture.environmentId,
    hostId: fixture.hostId,
    policy: { permissionEscalation: null, permissionMode: "auto" },
    threadId: fixture.activeThreadId,
    workspacePath: `/tmp/runtime-status-${fixture.hostId}`,
  });
  if (prepared.status !== "ready") {
    throw new Error("Expected an MCP session to be ready");
  }
  await harness.deps.mcpSessions.activate(
    harness.deps,
    prepared.session.binding,
  );
  return prepared.session.binding;
}

function countPreparedStatements(
  harness: TestAppHarness,
  work: () => void,
): number {
  const prepare = vi.spyOn(harness.db.$client, "prepare");
  try {
    work();
    return prepare.mock.calls.length;
  } finally {
    prepare.mockRestore();
  }
}

function statusChangedMessagesFor(
  messages: readonly string[],
  threadId: string,
): ThreadChangedMessage[] {
  return messages.flatMap((raw) => {
    const message = changedMessageSchema.parse(JSON.parse(raw));
    return message.entity === "thread" &&
      message.id === threadId &&
      message.changes.includes("status-changed")
      ? [message]
      : [];
  });
}

function hostDisconnectedMessagesFor(
  messages: readonly string[],
  hostId: string,
): string[] {
  return messages.filter((raw) => {
    const message = changedMessageSchema.parse(JSON.parse(raw));
    return (
      message.entity === "host" &&
      message.id === hostId &&
      message.changes.includes("host-disconnected")
    );
  });
}

function lastStatusChange(
  messages: readonly string[],
  threadId: string,
): ThreadChangedMessage {
  const statusMessages = statusChangedMessagesFor(messages, threadId);
  const last = statusMessages.at(-1);
  if (!last) {
    throw new Error(`no status-changed message for thread ${threadId}`);
  }
  return last;
}

describe("host thread runtime status notifications", () => {
  it("keeps a closed daemon socket hidden until the reconnect grace ends, without interrupting the thread", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedHostThreadsFixture(harness, 1);
      const socket = createMockHubSocket();
      harness.hub.subscribe(socket, { kind: "thread-list" });
      harness.hub.subscribe(socket, { kind: "host-list" });

      vi.useFakeTimers();
      try {
        handleDaemonSocketClosed(harness.deps, {
          sessionId: fixture.sessionId,
        });
        expect(
          lastStatusChange(socket.messages, fixture.activeThreadId).metadata
            ?.statusChange,
        ).toMatchObject({
          status: "active",
          runtime: { displayStatus: "active" },
        });
        expect(
          statusChangedMessagesFor(socket.messages, fixture.idleThreadId),
        ).toEqual([]);
        const hostChangesBeforeGraceEnd = hostDisconnectedMessagesFor(
          socket.messages,
          fixture.hostId,
        ).length;

        vi.advanceTimersByTime(HOST_RECONNECT_GRACE_MS);

        expect(
          lastStatusChange(socket.messages, fixture.activeThreadId).metadata
            ?.statusChange,
        ).toMatchObject({
          status: "active",
          runtime: {
            displayStatus: "waiting-for-host",
          },
        });
        expect(
          hostDisconnectedMessagesFor(socket.messages, fixture.hostId),
        ).toHaveLength(hostChangesBeforeGraceEnd + 1);
        expect(getThread(harness.db, fixture.activeThreadId)?.status).toBe(
          "active",
        );
      } finally {
        harness.hub.cancelPendingDaemonDisconnect(fixture.sessionId);
        vi.useRealTimers();
      }
    });
  });

  it("releases the active MCP binding after confirmed daemon loss", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedHostThreadsFixture(harness, 7);
      await prepareActiveMcpSession(harness, fixture);
      const cancelThread = vi.spyOn(harness.deps.mcpTools, "cancelThread");

      vi.useFakeTimers();
      try {
        handleDaemonSocketClosed(harness.deps, {
          sessionId: fixture.sessionId,
        });
        await vi.advanceTimersByTimeAsync(HOST_RECONNECT_GRACE_MS);
        await Promise.resolve();
        await Promise.resolve();

        expect(harness.deps.mcpSessions.active(fixture.activeThreadId)).toBe(
          null,
        );
        expect(cancelThread).toHaveBeenCalledWith(fixture.activeThreadId);
      } finally {
        harness.hub.cancelPendingDaemonDisconnect(fixture.sessionId);
        vi.useRealTimers();
      }
    });
  });

  it("tells clients a disconnected host's threads are active again when its daemon reconnects", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedHostThreadsFixture(harness, 6);
      const socket = createMockHubSocket();
      harness.hub.subscribe(socket, { kind: "thread-list" });

      vi.useFakeTimers();
      try {
        handleDaemonSocketClosed(harness.deps, {
          sessionId: fixture.sessionId,
        });
        vi.advanceTimersByTime(HOST_RECONNECT_GRACE_MS);
      } finally {
        vi.useRealTimers();
      }
      expect(
        lastStatusChange(socket.messages, fixture.activeThreadId).metadata
          ?.statusChange?.runtime.displayStatus,
      ).toBe("waiting-for-host");

      const reconnected = seedSession(harness.deps, fixture.hostId);
      onDaemonSocketOpen(harness.deps, {
        hostId: fixture.hostId,
        sessionId: reconnected.id,
        socket: createMockHubSocket(),
      });

      expect(
        lastStatusChange(socket.messages, fixture.activeThreadId).metadata
          ?.statusChange,
      ).toMatchObject({
        status: "active",
        runtime: { displayStatus: "active" },
      });
    });
  });

  it("sends only status snapshots, and only to active threads, across a disconnect, grace expiry and reconnect", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedHostThreadsFixture(harness, 7);
      const stoppingThreadId = seedThread(harness.deps, {
        projectId: fixture.projectId,
        environmentId: fixture.environmentId,
        status: "stopping",
      }).id;
      const socket = createMockHubSocket();
      harness.hub.subscribe(socket, { kind: "thread-list" });

      vi.useFakeTimers();
      try {
        handleDaemonSocketClosed(harness.deps, {
          sessionId: fixture.sessionId,
        });
        vi.advanceTimersByTime(HOST_RECONNECT_GRACE_MS);
      } finally {
        vi.useRealTimers();
      }
      const reconnected = seedSession(harness.deps, fixture.hostId);
      onDaemonSocketOpen(harness.deps, {
        hostId: fixture.hostId,
        sessionId: reconnected.id,
        socket: createMockHubSocket(),
      });

      for (const threadId of [fixture.idleThreadId, stoppingThreadId]) {
        expect(statusChangedMessagesFor(socket.messages, threadId)).toEqual([]);
      }
      expect(
        statusChangedMessagesFor(socket.messages, fixture.activeThreadId).map(
          (message) => message.metadata?.statusChange?.runtime.displayStatus,
        ),
      ).toEqual(["active", "waiting-for-host", "active"]);
    });
  });

  it("never shows a disconnect for a daemon that reconnects within the reconnect grace", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedHostThreadsFixture(harness, 5);
      const socket = createMockHubSocket();
      harness.hub.subscribe(socket, { kind: "thread-list" });

      vi.useFakeTimers();
      try {
        handleDaemonSocketClosed(harness.deps, {
          sessionId: fixture.sessionId,
        });
        vi.advanceTimersByTime(HOST_RECONNECT_GRACE_MS - 1_000);
        const reconnected = seedSession(harness.deps, fixture.hostId);
        harness.hub.registerDaemon(
          reconnected.id,
          fixture.hostId,
          createMockHubSocket(),
        );
        vi.advanceTimersByTime(HOST_RECONNECT_GRACE_MS);
      } finally {
        vi.useRealTimers();
      }

      expect(
        statusChangedMessagesFor(socket.messages, fixture.activeThreadId).map(
          (message) => message.metadata?.statusChange?.runtime.displayStatus,
        ),
      ).toEqual(["active"]);
    });
  });

  it("preserves the active MCP binding when the daemon reconnects during grace", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedHostThreadsFixture(harness, 8);
      const binding = await prepareActiveMcpSession(harness, fixture);
      const cancelThread = vi.spyOn(harness.deps.mcpTools, "cancelThread");

      vi.useFakeTimers();
      try {
        handleDaemonSocketClosed(harness.deps, {
          sessionId: fixture.sessionId,
        });
        vi.advanceTimersByTime(HOST_RECONNECT_GRACE_MS - 1_000);
        const reconnected = seedSession(harness.deps, fixture.hostId);
        harness.hub.registerDaemon(
          reconnected.id,
          fixture.hostId,
          createMockHubSocket(),
        );
        await vi.advanceTimersByTimeAsync(HOST_RECONNECT_GRACE_MS);

        expect(
          harness.deps.mcpSessions.active(fixture.activeThreadId),
        ).toMatchObject({ binding });
        expect(cancelThread).not.toHaveBeenCalled();
      } finally {
        harness.hub.cancelPendingDaemonDisconnect(fixture.sessionId);
        vi.useRealTimers();
      }
    });
  });

  it("publishes the disconnect fan-out only to active threads, in a statement count that does not grow with the host's thread count", async () => {
    await withTestHarness(async (harness) => {
      const small = seedHostThreadsFixture(harness, 2);
      const large = seedHostThreadsFixture(harness, 3);
      const largeActiveThreadIds = [
        large.activeThreadId,
        ...seedHostThreads(harness, {
          count: 2,
          fixture: large,
          status: "active",
        }),
      ];
      const largeIdleThreadIds = seedHostThreads(harness, {
        count: 300,
        fixture: large,
        status: "idle",
      });
      const stoppingThreadId = seedThread(harness.deps, {
        projectId: large.projectId,
        environmentId: large.environmentId,
        status: "stopping",
      }).id;
      const deletedActiveThread = seedThread(harness.deps, {
        projectId: large.projectId,
        environmentId: large.environmentId,
        status: "active",
      });
      markThreadDeleted(harness.db, harness.hub, {
        threadId: deletedActiveThread.id,
      });
      const archivedIdleThreadIds = seedHostThreads(harness, {
        count: 300,
        fixture: large,
        status: "idle",
      });
      const archivedActiveThreadId = seedThread(harness.deps, {
        projectId: large.projectId,
        environmentId: large.environmentId,
        status: "active",
      }).id;
      for (const threadId of [
        ...archivedIdleThreadIds,
        archivedActiveThreadId,
      ]) {
        archiveThread(harness.db, harness.hub, threadId);
      }
      const socket = createMockHubSocket();
      harness.hub.subscribe(socket, { kind: "thread-list" });
      getSessionById(harness.db, { sessionId: large.sessionId });

      const largeStatements = countPreparedStatements(harness, () =>
        handleDaemonSocketClosed(harness.deps, { sessionId: large.sessionId }),
      );
      harness.hub.cancelPendingDaemonDisconnect(large.sessionId);
      const largeMessages = [...socket.messages];
      socket.messages.length = 0;

      const smallStatements = countPreparedStatements(harness, () =>
        handleDaemonSocketClosed(harness.deps, { sessionId: small.sessionId }),
      );
      harness.hub.cancelPendingDaemonDisconnect(small.sessionId);

      expect(largeStatements).toBe(smallStatements);

      for (const threadId of [
        ...largeActiveThreadIds,
        archivedActiveThreadId,
      ]) {
        expect(
          lastStatusChange(largeMessages, threadId).metadata?.statusChange,
        ).toMatchObject({
          status: "active",
          runtime: { displayStatus: "active" },
        });
      }
      for (const threadId of [
        ...largeIdleThreadIds,
        stoppingThreadId,
        ...archivedIdleThreadIds,
        deletedActiveThread.id,
        small.activeThreadId,
      ]) {
        expect(statusChangedMessagesFor(largeMessages, threadId)).toEqual([]);
      }
    });
  });

  it("carries the settled post-interruption snapshot when the host is removed", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedHostThreadsFixture(harness, 4);
      const socket = createMockHubSocket();
      harness.hub.subscribe(socket, { kind: "thread-list" });

      handleHostRemoved(harness.deps, {
        hostId: fixture.hostId,
        sessionId: fixture.sessionId,
      });

      const activeSnapshots = statusChangedMessagesFor(
        socket.messages,
        fixture.activeThreadId,
      ).flatMap((message) =>
        message.metadata?.statusChange ? [message.metadata.statusChange] : [],
      );
      expect(activeSnapshots.length).toBeGreaterThan(0);
      expect(getThread(harness.db, fixture.activeThreadId)?.status).toBe(
        "idle",
      );
      expect(activeSnapshots.at(-1)).toMatchObject({
        status: "idle",
        runtime: { displayStatus: "idle" },
      });
      expect(
        statusChangedMessagesFor(socket.messages, fixture.idleThreadId),
      ).toEqual([]);
    });
  });
});
