import { describe, expect, it, vi } from "vitest";
import {
  collectLogLines,
  runCommand,
  setupCommandOutputTestEnvironment,
  stubServerApi,
  type CommandRegistrar,
} from "../helpers/command-output-harness.js";
import { registerThreadCommands } from "../../commands/thread/index.js";

describe("bb thread history restore", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerThreadCommands(program, () => "http://server");

  it("prints a running restore with its progress", async () => {
    const restore = vi.fn(async () => ({
      processedRows: 12,
      state: "restoring",
      totalRows: 40,
    }));
    stubServerApi({ "v1.threads.:id.history.restore.$post": restore });
    await runCommand(["thread", "history", "restore", "thr_cold"], register);
    expect(restore).toHaveBeenCalledWith({ param: { id: "thr_cold" } });
    expect(collectLogLines(vi.mocked(console.log))).toEqual([
      "History restore is running: 12 of 40 rows.",
    ]);
  });

  it("waits for the restore with --wait and prints progress to stderr", async () => {
    vi.useFakeTimers();
    try {
      const restore = vi
        .fn()
        .mockResolvedValueOnce({ processedRows: 12, state: "restoring", totalRows: 40 })
        .mockResolvedValueOnce({ processedRows: 30, state: "restoring", totalRows: 40 })
        .mockResolvedValueOnce({ state: "ready" });
      stubServerApi({ "v1.threads.:id.history.restore.$post": restore });
      const done = runCommand(
        ["thread", "history", "restore", "thr_cold", "--wait"],
        register,
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await done;
      expect(restore).toHaveBeenCalledTimes(3);
      expect(
        vi.mocked(console.error).mock.calls.map((call) => String(call[0])),
      ).toEqual([
        "Restoring history: 12 of 40 rows...",
        "Restoring history: 30 of 40 rows...",
      ]);
      expect(collectLogLines(vi.mocked(console.log))).toEqual([
        "History is ready.",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prints a ready history", async () => {
    stubServerApi({
      "v1.threads.:id.history.restore.$post": async () => ({ state: "ready" }),
    });
    await runCommand(["thread", "history", "restore", "thr_cold"], register);
    expect(collectLogLines(vi.mocked(console.log))).toEqual(["History is ready."]);
  });

  it("prints the server result with --json", async () => {
    stubServerApi({
      "v1.threads.:id.history.restore.$post": async () => ({ state: "ready" }),
    });
    await runCommand(
      ["thread", "history", "restore", "thr_cold", "--json"],
      register,
    );
    expect(JSON.parse(collectLogLines(vi.mocked(console.log)).join("\n"))).toEqual({ state: "ready" });
  });

  it("exits with the stored reason when the history cannot be restored", async () => {
    stubServerApi({
      "v1.threads.:id.history.restore.$post": async () =>
        new Response(
          JSON.stringify({
            code: "history_unavailable",
            message: "The stored history file is missing and the history cannot be restored.",
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        ),
    });
    await expect(
      runCommand(["thread", "history", "restore", "thr_cold"], register),
    ).rejects.toThrow("process.exit:1");
    const errors = vi.mocked(console.error).mock.calls.map((call) => String(call[0]));
    expect(errors.join("\n")).toContain("The stored history file is missing");
  });
});

describe("bb thread history", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerThreadCommands(program, () => "http://server");

  it("still lists a thread's prompt history without a subcommand name", async () => {
    const promptHistory = vi.fn(async () => ({ entries: [] }));
    stubServerApi({ "v1.threads.:id.prompt-history.$get": promptHistory });
    await runCommand(["thread", "history", "thr_1", "--limit", "5"], register);
    expect(promptHistory).toHaveBeenCalledWith({
      param: { id: "thr_1" },
      query: { limit: "5" },
    });
  });
});
