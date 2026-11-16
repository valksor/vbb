import { describe, expect, it } from "vitest";
import { createEnvironment } from "../src/data/environments.js";
import { upsertHost } from "../src/data/hosts.js";
import {
  createPendingInteraction,
  detachPendingPluginInteractionFromTurn,
  getPendingInteraction,
  interruptPendingInteractionsForThreadIds,
  setPendingInteractionInterrupted,
  setPendingInteractionResolved,
} from "../src/data/pending-interactions.js";
import { createProject } from "../src/data/projects.js";
import { createThread } from "../src/data/threads.js";
import { noopNotifier } from "../src/notifier.js";
import { createMigratedConnection } from "../src/testing.js";

function setup() {
  const db = createMigratedConnection();
  const host = upsertHost(db, noopNotifier, { name: "detach-host" });
  const { project } = createProject(db, noopNotifier, {
    name: "detach-project",
    source: { type: "local_path", hostId: host.id, path: "/tmp/detach" },
  });
  const environment = createEnvironment(db, noopNotifier, {
    providerOwnsPath: false,
    projectId: project.id,
    hostId: host.id,
    status: "ready",
  });
  const thread = createThread(db, noopNotifier, {
    projectId: project.id,
    environmentId: environment.id,
    providerId: "codex",
  });
  return { db, thread };
}

function pluginRow(
  db: ReturnType<typeof createMigratedConnection>,
  threadId: string,
  turnId: string | null,
) {
  return createPendingInteraction(db, {
    originKind: "plugin",
    pluginId: "fixture",
    rendererId: "fixture-form",
    threadId,
    turnId,
    payload: JSON.stringify({ kind: "plugin", title: "Form" }),
  });
}

describe("detachPendingPluginInteractionFromTurn", () => {
  it("clears the turn of a pending plugin row and returns the updated row", () => {
    const { db, thread } = setup();
    const row = pluginRow(db, thread.id, "turn-1");

    const detached = detachPendingPluginInteractionFromTurn(db, {
      id: row.id,
    });

    expect(detached).toMatchObject({
      id: row.id,
      status: "pending",
      turnId: null,
    });
    expect(getPendingInteraction(db, row.id)?.turnId).toBeNull();
  });

  it("returns null for a row that is already detached, resolved or interrupted", () => {
    const { db, thread } = setup();
    const alreadyDetached = pluginRow(db, thread.id, null);
    const resolved = pluginRow(db, thread.id, "turn-1");
    setPendingInteractionResolved(db, {
      id: resolved.id,
      resolution: JSON.stringify({ kind: "plugin_submitted" }),
    });
    const interrupted = pluginRow(db, thread.id, "turn-1");
    setPendingInteractionInterrupted(db, {
      id: interrupted.id,
      statusReason: "user",
    });

    for (const row of [alreadyDetached, resolved, interrupted]) {
      expect(detachPendingPluginInteractionFromTurn(db, { id: row.id })).toBe(
        null,
      );
    }
    expect(getPendingInteraction(db, resolved.id)?.turnId).toBe("turn-1");
    expect(getPendingInteraction(db, interrupted.id)?.turnId).toBe("turn-1");
  });

  it("leaves a provider row bound to its turn", () => {
    const { db, thread } = setup();
    const provider = createPendingInteraction(db, {
      threadId: thread.id,
      turnId: "turn-1",
      providerId: "codex",
      providerThreadId: "provider-thread",
      providerRequestId: "request-1",
      payload: JSON.stringify({}),
    });

    expect(
      detachPendingPluginInteractionFromTurn(db, { id: provider.id }),
    ).toBe(null);
    expect(getPendingInteraction(db, provider.id)?.turnId).toBe("turn-1");
  });
});

describe("interruptPendingInteractionsForThreadIds exclusions", () => {
  it("interrupts every pending row of the threads except the excluded ids", () => {
    const { db, thread } = setup();
    const spared = pluginRow(db, thread.id, null);
    const closed = pluginRow(db, thread.id, null);

    const interrupted = interruptPendingInteractionsForThreadIds(db, {
      terminalHandoffs: "preserve",
      excludedIds: [spared.id],
      statusReason: "manual-stop",
      threadIds: [thread.id],
    });

    expect(interrupted.map((row) => row.id)).toEqual([closed.id]);
    expect(getPendingInteraction(db, spared.id)?.status).toBe("pending");
    expect(getPendingInteraction(db, closed.id)?.status).toBe("interrupted");
  });

  it("interrupts everything when no ids are excluded", () => {
    const { db, thread } = setup();
    const first = pluginRow(db, thread.id, null);
    const second = pluginRow(db, thread.id, null);

    const interrupted = interruptPendingInteractionsForThreadIds(db, {
      terminalHandoffs: "preserve",
      excludedIds: [],
      statusReason: "thread-deleted",
      threadIds: [thread.id],
    });

    expect(interrupted.map((row) => row.id).sort()).toEqual(
      [first.id, second.id].sort(),
    );
  });
});
