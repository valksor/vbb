import { describe, expect, it, vi } from "vitest";
import * as fixtures from "../helpers/command-output-fixtures.js";
import {
  setupCommandOutputTestEnvironment,
  runCommand,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import { registerThreadCommands } from "../../commands/thread/index.js";

describe("bb thread tell command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerThreadCommands(program, () => "http://server");

  it.each([
    [
      "destroyed",
      false,
      "bb thread spawn --project proj-1 --prompt 'Continue from @thread:thread-gone'",
    ],
  ] as const)(
    "bb thread tell gives a spawn command for a %s environment (restorable: %s)",
    async (reason, canRestoreEnvironment, hint) => {
      stubServerApi({
        "v1.threads.:id.$get": async () => ({
          ...fixtures.makeThread({
            id: "thread-gone",
            projectId: "proj-1",
            providerId: "codex",
          }),
          canRestoreEnvironment,
        }),
        "v1.threads.:id.send.$post": async () =>
          new Response(
            JSON.stringify({
              code: "thread_environment_unavailable",
              message: "Thread environment is unavailable",
              details: { reason, environmentStatus: null },
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
      });

      await expect(
        runCommand(["thread", "tell", "thread-gone", "hello"], register),
      ).rejects.toThrow("process.exit:1");

      const errors = vi
        .mocked(console.error)
        .mock.calls.map((call) => String(call[0]));
      expect(errors.some((line) => line.includes(hint))).toBe(true);
    },
  );
});
