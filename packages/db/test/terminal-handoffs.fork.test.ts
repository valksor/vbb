import { describe, expect, it } from "vitest";
import {
  terminalHandoffInteractionSchema,
  type TerminalHandoffPayload,
} from "@bb/domain";
import { createMigratedConnection } from "../src/testing.js";
import { projects, threads } from "../src/schema.js";
import {
  createPendingInteraction,
  getTerminalHandoffByCall,
  getPendingInteraction,
  interruptPendingInteractionsForThreadIds,
  updateTerminalHandoffPayload,
} from "../src/data/pending-interactions.js";

describe("terminal handoff persistence", () => {
  it("finds the originating call within its thread and claims a payload once", () => {
    const db = createMigratedConnection();
    try {
      db.insert(projects)
        .values({ id: "project", name: "Project", createdAt: 1, updatedAt: 1 })
        .run();
      for (const id of ["thread-a", "thread-b"]) {
        db.insert(threads)
          .values({
            id,
            projectId: "project",
            providerId: "provider",
            latestAttentionAt: 1,
            createdAt: 1,
            updatedAt: 1,
          })
          .run();
      }
      const payload: TerminalHandoffPayload = {
        kind: "terminal_command",
        command: "printf '%s\\n' \"$HOME\"\necho done",
        language: "sh",
        cwd: "/tmp",
        reason: "input",
        environmentId: "env",
        hostId: "host",
        source: { callId: "call", turnId: "turn" },
        launch: { state: "unattempted" },
      };
      const serialized = JSON.stringify(payload);
      const row = createPendingInteraction(db, {
        originKind: "core",
        turnId: null,
        threadId: "thread-a",
        payload,
      });
      createPendingInteraction(db, {
        originKind: "core",
        turnId: null,
        threadId: "thread-b",
        payload,
      });
      const otherTurn = createPendingInteraction(db, {
        originKind: "core",
        turnId: null,
        threadId: "thread-a",
        payload: { ...payload, source: { callId: "call", turnId: "other" } },
      });
      expect(
        getTerminalHandoffByCall(db, {
          threadId: "thread-a",
          turnId: "turn",
          callId: "call",
        })?.id,
      ).toBe(row.id);
      expect(
        getTerminalHandoffByCall(db, {
          threadId: "thread-a",
          turnId: "turn",
          callId: "other",
        }),
      ).toBeNull();
      expect(
        getTerminalHandoffByCall(db, {
          threadId: "other",
          turnId: "turn",
          callId: "call",
        }),
      ).toBeNull();
      expect(
        getTerminalHandoffByCall(db, {
          threadId: "thread-a",
          turnId: "other",
          callId: "call",
        })?.id,
      ).toBe(otherTurn.id);
      expect(
        terminalHandoffInteractionSchema.parse({
          ...row,
          origin: { kind: "core", feature: "terminal_handoff" },
          payload: JSON.parse(row.payload),
          resolution: null,
        }).payload.command,
      ).toBe(payload.command);
      const next = JSON.stringify({
        ...payload,
        launch: {
          state: "launching",
          attemptId: "attempt",
          targetId: "target",
          targetLabel: "Terminal",
        },
      });
      expect(
        updateTerminalHandoffPayload(db, {
          id: row.id,
          previousPayload: serialized,
          payload: next,
        })?.payload,
      ).toBe(next);
      expect(
        updateTerminalHandoffPayload(db, {
          id: row.id,
          previousPayload: serialized,
          payload: next,
        }),
      ).toBeNull();
    } finally {
      db.$client.close();
    }
  });
  it.each([
    ["preserve", "pending", "launching", "interrupted"],
    ["include", "interrupted", "uncertain", "interrupted"],
    ["only", "interrupted", "uncertain", "pending"],
  ] as const)(
    "selects %s terminal handoffs and respects exclusions",
    (selector, status, launch, pluginStatus) => {
      const db = createMigratedConnection();
      try {
        db.insert(projects)
          .values({
            id: "project",
            name: "Project",
            createdAt: 1,
            updatedAt: 1,
          })
          .run();
        db.insert(threads)
          .values({
            id: "thread",
            projectId: "project",
            providerId: "provider",
            latestAttentionAt: 1,
            createdAt: 1,
            updatedAt: 1,
          })
          .run();
        const payload: TerminalHandoffPayload = {
          kind: "terminal_command",
          command: "echo ok",
          language: "sh",
          cwd: "/tmp",
          reason: "test",
          environmentId: "env",
          hostId: "host",
          source: null,
          launch: {
            state: "launching",
            attemptId: "attempt",
            targetId: "target",
            targetLabel: "Terminal",
          },
        };
        const row = createPendingInteraction(db, {
          originKind: "core",
          turnId: null,
          threadId: "thread",
          payload,
        });
        const excluded = createPendingInteraction(db, {
          originKind: "core",
          turnId: null,
          threadId: "thread",
          payload,
        });
        const plugin = createPendingInteraction(db, {
          originKind: "plugin",
          pluginId: "plugin",
          rendererId: "renderer",
          turnId: null,
          threadId: "thread",
          payload: "{}",
        });
        interruptPendingInteractionsForThreadIds(db, {
          terminalHandoffs: selector,
          excludedIds: [excluded.id],
          statusReason: "stop",
          threadIds: ["thread"],
        });
        const current = getPendingInteraction(db, row.id)!;
        expect(current.status).toBe(status);
        expect(JSON.parse(current.payload).launch.state).toBe(launch);
        const spared = getPendingInteraction(db, excluded.id)!;
        expect(spared.status).toBe("pending");
        expect(JSON.parse(spared.payload).launch.state).toBe("launching");
        expect(getPendingInteraction(db, plugin.id)?.status).toBe(pluginStatus);
      } finally {
        db.$client.close();
      }
    },
  );
});
