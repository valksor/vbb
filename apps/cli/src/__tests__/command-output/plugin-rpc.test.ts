import { describe, expect, it, vi } from "vitest";
import {
  collectLogPayloads,
  runCommand,
  setupCommandOutputTestEnvironment,
  type CommandRegistrar,
} from "../helpers/command-output-harness.js";
import { registerPluginCommands } from "../../commands/plugin.js";

describe("bb plugin rpc call refusals", () => {
  setupCommandOutputTestEnvironment();
  const register: CommandRegistrar = (program) =>
    registerPluginCommands(program, () => "http://server");

  it.each([
    [false, "forbidden"],
    [true, "forbidden"],
    [false, "future_refusal"],
    [true, "future_refusal"],
  ] as const)(
    "prints the code and message and exits 1 (json=%s, code=%s)",
    async (json, code) => {
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json(
          {
            ok: false,
            error: { code, message: "Only connect may call" },
          },
          { status: 403 },
        ),
      );
      await expect(
        runCommand(
          [
            "plugin",
            "rpc",
            "call",
            "private",
            "write",
            ...(json ? ["--json"] : []),
          ],
          register,
        ),
      ).rejects.toThrow("process.exit:1");
      expect(console.error).toHaveBeenCalledWith(
        `Error: ${code}: HTTP 403: Only connect may call`,
      );
      if (json) {
        const [payload] = collectLogPayloads(vi.mocked(console.log));
        expect(JSON.parse(payload ?? "")).toMatchObject({
          ok: false,
          error: {
            code,
            message: `${code}: HTTP 403: Only connect may call`,
          },
        });
      }
    },
  );
});

describe("bb plugin rpc request-confirmation", () => {
  setupCommandOutputTestEnvironment();
  const register: CommandRegistrar = (program) =>
    registerPluginCommands(program, () => "http://server");
  it.each([
    [
      { status: "pending", requestId: "req-1" },
      "Select Review pending plugin request… in BB Desktop to confirm. Pending requests expire two minutes after the first submission.",
    ],
    [{ status: "busy" }, "BB Desktop already has a pending request."],
    [
      { status: "unavailable" },
      "This change requires a local server started by BB Desktop.",
    ],
  ] as const)("prints $status", async (result, message) => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(result));
    await runCommand(
      [
        "plugin",
        "rpc",
        "request-confirmation",
        "auto-review",
        "write",
        "--thread",
        "t1",
        "--skip-auto-review",
        "true",
      ],
      register,
    );
    expect(console.log).toHaveBeenCalledWith(message);
  });
  it("prints JSON and rejects invalid boolean input", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({ status: "pending", requestId: "req-1" }),
    );
    const args = [
      "plugin",
      "rpc",
      "request-confirmation",
      "auto-review",
      "write",
      "--thread",
      "t1",
      "--skip-auto-review",
    ];
    await runCommand([...args, "false", "--json"], register);
    expect(
      JSON.parse(collectLogPayloads(vi.mocked(console.log))[0] ?? ""),
    ).toEqual({ status: "pending", requestId: "req-1" });
    expect(vi.mocked(fetch).mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({ threadId: "t1", skipAutoReview: false }),
    );
    await expect(runCommand([...args, "yes"], register)).rejects.toThrow(
      "process.exit:1",
    );
    expect(console.error).toHaveBeenCalledWith(
      "Error: --skip-auto-review must be true or false.",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
