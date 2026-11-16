import { describe, expect, it, vi } from "vitest";
import {
  setupCommandOutputTestEnvironment,
  collectLogLines,
  runCommand,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import * as fixtures from "../helpers/command-output-fixtures.js";
import { makePlanApprovalPayload } from "../helpers/command-output-fixtures.fork.js";
import { jsonResponse } from "../helpers/thread-show-api.fork.js";
import { registerThreadCommands } from "../../commands/thread/index.js";

describe("bb thread interactions command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerThreadCommands(program, () => "http://server");

  it("bb thread interactions show prints the deny message when the resolution carries one", async () => {
    const getInteraction = vi.fn(async () =>
      fixtures.makePendingInteraction({
        id: "int-show-deny-message",
        providerId: "claude-code",
        threadId: "thread-show-deny-message",
        status: "resolved",
        resolvedAt: Date.now(),
        payload: makePlanApprovalPayload("item-plan-deny"),
        resolution: {
          decision: "deny",
          message: "Wait for the deploy window\u0007",
        },
      }),
    );
    stubServerApi({
      "v1.threads.:id.interactions.:interactionId.$get": getInteraction,
    });

    await runCommand(
      [
        "thread",
        "interactions",
        "show",
        "int-show-deny-message",
        "thread-show-deny-message",
      ],
      register,
    );

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines).toContain("Resolution:");
    expect(lines).toContain("  Decision: deny");
    expect(lines).toContain("  Message: Wait for the deploy window");
  });

  it("bb thread interactions show omits the deny message when the resolution has none", async () => {
    const getInteraction = vi.fn(async () =>
      fixtures.makePendingInteraction({
        id: "int-show-deny-plain",
        providerId: "codex",
        threadId: "thread-show-deny-plain",
        status: "resolved",
        resolvedAt: Date.now(),
        resolution: {
          decision: "deny",
        },
      }),
    );
    stubServerApi({
      "v1.threads.:id.interactions.:interactionId.$get": getInteraction,
    });

    await runCommand(
      [
        "thread",
        "interactions",
        "show",
        "int-show-deny-plain",
        "thread-show-deny-plain",
      ],
      register,
    );

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines).toContain("  Decision: deny");
    expect(lines.some((line) => line.startsWith("  Message:"))).toBe(false);
  });

  it("bb thread interactions deny passes --message for plan approvals", async () => {
    const payload = makePlanApprovalPayload("item-plan-deny");
    const getInteraction = vi.fn(async () =>
      fixtures.makePendingInteraction({
        id: "int-plan-deny",
        providerId: "claude-code",
        threadId: "thread-plan-deny",
        payload,
      }),
    );
    const resolveInteraction = vi.fn(async () =>
      fixtures.makePendingInteraction({
        id: "int-plan-deny",
        providerId: "claude-code",
        threadId: "thread-plan-deny",
        payload,
        status: "resolving",
        resolvedAt: null,
        resolution: {
          decision: "deny",
          message: "Drop the migration step, then propose the plan again.",
        },
      }),
    );
    stubServerApi({
      "v1.threads.:id.interactions.:interactionId.$get": getInteraction,
      "v1.threads.:id.interactions.:interactionId.resolve.$post":
        resolveInteraction,
    });

    await runCommand(
      [
        "thread",
        "interactions",
        "deny",
        "int-plan-deny",
        "thread-plan-deny",
        "--message",
        "Drop the migration step, then propose the plan again.",
      ],
      register,
    );

    expect(resolveInteraction).toHaveBeenCalledWith({
      param: {
        id: "thread-plan-deny",
        interactionId: "int-plan-deny",
      },
      json: {
        decision: "deny",
        message: "Drop the migration step, then propose the plan again.",
      },
    });
  });

  it("bb thread interactions deny rejects --message for non-plan approvals before posting", async () => {
    const getInteraction = vi.fn(async () =>
      fixtures.makePendingInteraction({
        id: "int-command-deny-message",
        providerId: "codex",
        threadId: "thread-command-deny-message",
        payload: fixtures.makeCommandApprovalPayload("item-command-deny"),
      }),
    );
    const resolveInteraction = vi.fn();
    stubServerApi({
      "v1.threads.:id.interactions.:interactionId.$get": getInteraction,
      "v1.threads.:id.interactions.:interactionId.resolve.$post":
        resolveInteraction,
    });

    await expect(
      runCommand(
        [
          "thread",
          "interactions",
          "deny",
          "int-command-deny-message",
          "thread-command-deny-message",
          "--message",
          "Drop the migration step.",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(resolveInteraction).not.toHaveBeenCalled();
    expect(collectLogLines(vi.mocked(console.error)).join("\n")).toContain(
      "A deny message is only accepted for plan approvals",
    );
  });

  it("bb thread interactions respond prints the app-answer refusal and exits non-zero", async () => {
    const respond = vi.fn(async () =>
      jsonResponse(403, {
        code: "app_answer_required",
        message: "This form must be answered in the bb app.",
      }),
    );
    stubServerApi({
      "v1.threads.:id.interactions.:interactionId.respond.$post": respond,
    });

    await expect(
      runCommand(
        [
          "thread",
          "interactions",
          "respond",
          "int-plan-form",
          "thread-plan-form",
          "--value",
          '{"approved":true}',
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(respond).toHaveBeenCalledOnce();
    expect(collectLogLines(vi.mocked(console.error))).toEqual([
      "Error: Failed to respond to interaction int-plan-form: HTTP 403: This form must be answered in the bb app.",
    ]);
  });
});

describe("terminal handoff interactions", () => {
  setupCommandOutputTestEnvironment();
  const register: CommandRegistrar = (program) =>
    registerThreadCommands(program, () => "http://server");
  const handoff = {
    id: "handoff-1",
    threadId: "thread-1",
    turnId: null,
    status: "pending",
    statusReason: null,
    createdAt: 1,
    resolvedAt: null,
    origin: { kind: "core", feature: "terminal_handoff" },
    payload: {
      kind: "terminal_command",
      command: "printf hi",
      cwd: "/tmp",
      hostId: "host-1",
      environmentId: "env-1",
      language: "sh",
      reason: "User action",
      source: null,
      launch: { state: "unattempted" },
    },
    resolution: null,
  };

  it("lists and shows terminal requests", async () => {
    stubServerApi({
      "v1.threads.:id.interactions.$get": vi.fn(async () => [handoff]),
      "v1.threads.:id.interactions.:interactionId.$get": vi.fn(
        async () => handoff,
      ),
    });
    await runCommand(["thread", "interactions", "list", "thread-1"], register);
    expect(collectLogLines(vi.mocked(console.log)).join("\n")).toContain(
      "Run command in terminal",
    );
    await runCommand(
      ["thread", "interactions", "show", "handoff-1", "thread-1"],
      register,
    );
    const text = collectLogLines(vi.mocked(console.log)).join("\n");
    expect(text).toContain("Command: printf hi");
    expect(text).toContain("Launch state: unattempted");
  });

  it("rejects an unexpected terminal response to generic resolution", async () => {
    const approval = fixtures.makePendingInteraction({
      id: "approval-1",
      threadId: "thread-1",
      providerId: "codex",
    });
    const resolve = vi.fn(async () => handoff);
    stubServerApi({
      "v1.threads.:id.interactions.:interactionId.$get": vi.fn(
        async () => approval,
      ),
      "v1.threads.:id.interactions.:interactionId.resolve.$post": resolve,
    });
    await expect(
      runCommand(
        ["thread", "interactions", "approve", "approval-1", "thread-1"],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(resolve).toHaveBeenCalledOnce();
    expect(collectLogLines(vi.mocked(console.error)).join("\n")).toContain(
      "terminal-handoff resolve",
    );
    expect(collectLogLines(vi.mocked(console.log)).join("\n")).not.toContain(
      "approved",
    );
  });

  it("directs generic approval to the handoff command without resolving", async () => {
    const resolve = vi.fn();
    stubServerApi({
      "v1.threads.:id.interactions.:interactionId.$get": vi.fn(
        async () => handoff,
      ),
      "v1.threads.:id.interactions.:interactionId.resolve.$post": resolve,
    });
    await expect(
      runCommand(
        ["thread", "interactions", "approve", "handoff-1", "thread-1"],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(collectLogLines(vi.mocked(console.error)).join("\n")).toContain(
      "terminal-handoff resolve",
    );
    expect(resolve).not.toHaveBeenCalled();
  });
});
