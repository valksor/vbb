import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BRAND_APP_USAGE_LINES } from "@bb/config/brand";
import { warnReservedPluginCommands } from "../plugin-cli-proxy.fork.js";

const cliRoot = fileURLToPath(new URL("../../", import.meta.url));

function runCli(
  args: string[],
): Promise<{ exitCode: number; stderr: string; stdout: string }> {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    BB_CLI_REEXEC: "1",
    BB_SERVER_URL: "http://127.0.0.1:1",
  };
  delete environment.BB_CLI;
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--conditions=source", "--import", "tsx", "src/index.ts", ...args],
      { cwd: cliRoot, env: environment },
      (error, stdout, stderr) => {
        resolve({
          exitCode:
            error === null
              ? 0
              : typeof error.code === "number"
                ? error.code
                : 1,
          stderr,
          stdout,
        });
      },
    );
  });
}

describe.skipIf(process.platform === "win32")("vbb help and version", () => {
  it("prints one combined help: CLI commands, then the App section", async () => {
    const result = await runCli(["--help"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Usage: vbb [options] [command]");
    expect(result.stdout).toContain("Quick start:\n  vbb status");
    expect(result.stdout).toContain("\nApp:\n");
    for (const line of BRAND_APP_USAGE_LINES) {
      expect(result.stdout, line).toContain(`  ${line}\n`);
    }
    expect(result.stdout).not.toMatch(/^\s+bb (status|thread)/mu);
  }, 30_000);

  it("prints the version with -V", async () => {
    const result = await runCli(["-V"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/u);
  }, 30_000);

  it("names vbb in a usage error", async () => {
    const result = await runCli(["thread", "spawn"]);

    expect(result.stderr).toContain("Usage: vbb thread spawn");
    expect(result.stderr).not.toContain("Usage: bb ");
  }, 30_000);
});

describe("reserved plugin command names", () => {
  it("warns when a plugin registers a command the app launcher owns", () => {
    const written: string[] = [];
    const entry = (name: string) => ({
      commands: [],
      name,
      pluginId: `plugin-${name}`,
      summary: "",
    });

    warnReservedPluginCommands(
      [entry("start"), entry("tasks"), entry("host-daemon"), entry("client")],
      (message) => written.push(message),
    );

    expect(written).toHaveLength(3);
    expect(written[0]).toContain('plugin "plugin-start"');
    expect(written[0]).toContain('"start"');
    expect(written.join("\n")).not.toContain("tasks");
  });

  it("stays quiet for ordinary plugin commands", () => {
    const written: string[] = [];
    warnReservedPluginCommands(
      [{ commands: [], name: "tasks", pluginId: "tasks", summary: "" }],
      (message) => written.push(message),
    );
    expect(written).toEqual([]);
  });
});
