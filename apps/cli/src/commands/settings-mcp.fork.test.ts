import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  collectLogPayloads,
  runCommand,
  setupCommandOutputTestEnvironment,
  stubServerApi,
} from "../__tests__/helpers/command-output-harness.js";
import { registerSettingsCommands } from "./settings.js";

describe("settings mcp", () => {
  setupCommandOutputTestEnvironment();
  const register = (program: Parameters<typeof registerSettingsCommands>[0]) =>
    registerSettingsCommands(program, () => "http://server");
  const text = '{\r\n  "mcpServers": {}\r\n}\r\n';
  const config = { text, sha256: "a".repeat(64), validationError: null };

  it("prints exact raw text and structured output", async () => {
    stubServerApi({ "v1.system.mcp-config.$get": vi.fn(async () => config) });
    const output = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    await runCommand(["settings", "mcp"], register);
    expect(output).toHaveBeenCalledWith(text);
    await runCommand(["settings", "mcp", "show", "--json"], register);
    expect(JSON.parse(collectLogPayloads(vi.mocked(console.log))[0])).toEqual(
      config,
    );
  });

  it("sends exact file and stdin text with the current revision", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-mcp-cli-"));
    try {
      const path = join(dir, "config.json");
      await writeFile(path, text);
      const put = vi.fn(
        async (_arg: {
          json: { text: string; expectedSha256: string | null };
        }) => config,
      );
      stubServerApi({
        "v1.system.mcp-config.$get": vi.fn(async () => config),
        "v1.system.mcp-config.$put": put,
      });
      await runCommand(["settings", "mcp", "set", "--file", path], register);
      vi.spyOn(process, "stdin", "get").mockReturnValue(
        Readable.from([text]) as typeof process.stdin,
      );
      await runCommand(["settings", "mcp", "set", "--file", "-"], register);
      expect(put).toHaveBeenCalledTimes(2);
      expect(put.mock.calls.map(([arg]) => arg)).toEqual([
        { json: { text, expectedSha256: config.sha256 } },
        { json: { text, expectedSha256: config.sha256 } },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([400, 409])("surfaces server error %s", async (status) => {
    const dir = await mkdtemp(join(tmpdir(), "bb-mcp-cli-"));
    try {
      const path = join(dir, "config.json");
      await writeFile(path, text);
      stubServerApi({
        "v1.system.mcp-config.$get": vi.fn(async () => config),
        "v1.system.mcp-config.$put": vi.fn(async () =>
          Response.json(
            { code: "error", message: "server rejected" },
            { status },
          ),
        ),
      });
      await expect(
        runCommand(["settings", "mcp", "set", "--file", path], register),
      ).rejects.toThrow("process.exit:1");
      expect(vi.mocked(console.error).mock.calls.flat().join(" ")).toContain(
        "server rejected",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
