import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerTerminalHandoffCommands } from "../commands/terminal-handoff.fork.js";

const commandText = "printf '%s\\n' \"hello $USER\"\n  echo done\n";
const interaction = {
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
    command: commandText,
    language: "bash",
    cwd: "/tmp",
    reason: "Ask user",
    environmentId: "env-1",
    hostId: "host-1",
    source: null,
    launch: {
      state: "acknowledged",
      attemptId: "attempt-1",
      targetId: "term-1",
      targetLabel: "Terminal",
    },
  },
  resolution: null,
};
let requests: { url: string; init: RequestInit | undefined }[];
let directory: string;
let stdinDescriptor: PropertyDescriptor | undefined;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "handoff-cli-"));
  requests = [];
  stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`process.exit:${code}`);
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return Response.json(interaction);
    }),
  );
});
afterEach(async () => {
  if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function run(...args: string[]) {
  const program = new Command().exitOverride();
  registerTerminalHandoffCommands(program, () => "http://localhost");
  await program.parseAsync(["node", "bb", "terminal-handoff", ...args]);
}

describe("terminal handoff CLI", () => {
  it("creates with exact file bytes, explicit thread and inherited caller identity", async () => {
    const file = join(directory, "command.sh");
    await writeFile(file, commandText);
    vi.stubEnv("BB_THREAD_ID", "caller-thread");
    await run(
      "create",
      file,
      "--thread",
      "thread-1",
      "--cwd",
      "/tmp",
      "--language",
      "bash",
      "--reason",
      "Ask user",
      "--json",
    );
    expect(requests[0]?.url).toContain("/threads/thread-1/terminal-handoffs");
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      command: commandText,
      cwd: "/tmp",
      language: "bash",
      reason: "Ask user",
    });
    expect(
      new Headers(requests[0]?.init?.headers).get("x-bb-caller-thread"),
    ).toBe("caller-thread");
    expect(vi.mocked(console.log)).toHaveBeenCalledWith(
      JSON.stringify(interaction, null, 2),
    );
  });
  it("reads stdin without changing the command", async () => {
    const stdin = new PassThrough();
    Object.defineProperty(process, "stdin", {
      value: stdin,
      configurable: true,
    });
    const result = run(
      "create",
      "-",
      "--thread",
      "thread-1",
      "--cwd",
      "/tmp",
      "--language",
      "bash",
      "--reason",
      "Ask user",
    );
    stdin.end(commandText);
    await result;
    expect(JSON.parse(String(requests[0]?.init?.body)).command).toBe(
      commandText,
    );
    expect(console.log).toHaveBeenCalledWith(
      "Created terminal handoff handoff-1.",
    );
  });
  it("shows, launches again with a target, and reports failure details", async () => {
    await run("show", "handoff-1");
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Launch state: acknowledged"),
    );
    await run("run", "handoff-1", "--target", "term-1", "--again");
    expect(JSON.parse(String(requests[1]?.init?.body))).toEqual({
      targetId: "term-1",
      again: true,
    });
    expect(console.log).toHaveBeenCalledWith(
      "Command sent to Terminal. Completion is not confirmed.",
    );
    await run(
      "resolve",
      "handoff-1",
      "--outcome",
      "failed",
      "--details",
      " exact details ",
    );
    expect(JSON.parse(String(requests[2]?.init?.body))).toEqual({
      kind: "terminal_command_outcome",
      outcome: "failed",
      details: " exact details ",
    });
  });
  it("shows persisted outcomes, failure details and launch errors", async () => {
    for (const outcome of ["completed", "failed", "cancelled"] as const) {
      const resolution =
        outcome === "failed"
          ? {
              kind: "terminal_command_outcome",
              outcome,
              details: "  exact details  ",
            }
          : { kind: "terminal_command_outcome", outcome };
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json({
          ...interaction,
          status: "resolved",
          resolution,
          payload: {
            ...interaction.payload,
            launch: {
              ...interaction.payload.launch,
              state: "failed",
              errorCode: "denied",
              errorMessage: "Launch denied",
            },
          },
        }),
      );
      await run("show", "handoff-1");
      expect(console.log).toHaveBeenCalledWith(`Outcome: ${outcome}`);
      expect(console.log).toHaveBeenCalledWith("Launch error: Launch denied");
      if (outcome === "failed")
        expect(console.log).toHaveBeenCalledWith(
          "Failure details:   exact details  ",
        );
    }
  });

  it("returns SDK interactions as JSON for show, run and every outcome", async () => {
    await run("show", "handoff-1", "--json");
    await run("run", "handoff-1", "--json");
    for (const outcome of ["completed", "failed", "cancelled"]) {
      await run("resolve", "handoff-1", "--outcome", outcome, "--json");
      expect(JSON.parse(String(requests.at(-1)?.init?.body))).toEqual({
        kind: "terminal_command_outcome",
        outcome,
      });
    }
    expect(vi.mocked(console.log)).toHaveBeenCalledTimes(5);
    expect(vi.mocked(console.log)).toHaveBeenCalledWith(
      JSON.stringify(interaction, null, 2),
    );
  });
  it("rejects missing and invalid options before sending requests", async () => {
    await expect(
      run(
        "create",
        "x",
        "--cwd",
        "/tmp",
        "--language",
        "sh",
        "--reason",
        "reason",
      ),
    ).rejects.toThrow();
    await expect(
      run(
        "create",
        "x",
        "--thread",
        "thread-1",
        "--cwd",
        "/tmp",
        "--language",
        "fish",
        "--reason",
        "reason",
      ),
    ).rejects.toThrow();
    await expect(run("resolve", "id", "--outcome", "unknown")).rejects.toThrow(
      "process.exit:1",
    );
    await expect(
      run("resolve", "id", "--outcome", "completed", "--details", "no"),
    ).rejects.toThrow("process.exit:1");
    expect(requests).toHaveLength(0);
  });
  it("surfaces server rejections", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json(
        {
          code: "terminal_handoff_user_only",
          message: "Only the user can launch this terminal handoff.",
        },
        { status: 403 },
      ),
    );
    await expect(run("run", "handoff-1")).rejects.toThrow("process.exit:1");
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "Only the user can launch this terminal handoff.",
      ),
    );
  });
});
