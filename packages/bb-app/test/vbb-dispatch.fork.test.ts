import { afterEach, describe, expect, it, vi } from "vitest";
import { BRAND_APP_USAGE_LINES } from "@bb/config/brand";
import {
  LAUNCHER_COMMAND_NAMES,
  parseLauncherArgs,
  resolveBbAppCommand,
  runBbApp,
} from "../src/launcher.js";
import { dispatchVbb, routeVbbArguments } from "../src/vbb-dispatch.fork.js";

const NO_THREAD: NodeJS.ProcessEnv = {};
const IN_THREAD: NodeJS.ProcessEnv = { BB_THREAD_ID: "thr_abc" };

function route(args: string[], env: NodeJS.ProcessEnv = NO_THREAD) {
  return routeVbbArguments(args, env);
}

describe("vbb argument routing", () => {
  it("sends every launcher command name to the launcher and none resolve to invalid", () => {
    expect([...LAUNCHER_COMMAND_NAMES].sort()).toEqual([
      "client",
      "config",
      "env",
      "host-daemon",
      "start",
      "stop",
    ]);
    for (const name of LAUNCHER_COMMAND_NAMES) {
      expect(route([name]).route, name).toBe("launcher");
      expect(resolveBbAppCommand([name]).kind, name).not.toBe("invalid");
    }
  });

  it("sends launcher commands with arguments to the launcher", () => {
    expect(route(["client", "run-command", "on"]).route).toBe("launcher");
    expect(route(["config", "set", "BB_APP_URL", "https://x"]).route).toBe(
      "launcher",
    );
    expect(route(["--data-dir", "/x", "stop"]).route).toBe("launcher");
  });

  it("sends launcher options alone to the launcher", () => {
    expect(route(["--data-dir", "/x"]).route).toBe("launcher");
    expect(route(["--no-in-app-updates"]).route).toBe("launcher");
  });

  it("sends CLI commands and CLI-only flags to the CLI without throwing", () => {
    expect(route(["thread", "list", "--limit", "5"])).toEqual({
      args: ["thread", "list", "--limit", "5"],
      route: "cli",
    });
    expect(() =>
      parseLauncherArgs(["thread", "list", "--limit", "5"]),
    ).toThrow();
    expect(route(["status"]).route).toBe("cli");
    expect(route(["plugin", "list"]).route).toBe("cli");
    expect(route(["--limit", "5"]).route).toBe("cli");
  });

  it("sends a command name the launcher does not know to the CLI", () => {
    expect(route(["brand-new-plugin-command", "go"]).route).toBe("cli");
  });

  it("prints the combined help through the CLI for help, -h, --help, and the version for -V", () => {
    for (const first of ["help", "-h", "--help"]) {
      expect(route([first, "anything"])).toEqual({
        args: [first, "anything"],
        route: "cli",
      });
    }
    expect(route(["-V"]).route).toBe("cli");
    expect(route(["--version"]).route).toBe("cli");
  });

  it("starts the app with no arguments, and prints help inside a thread", () => {
    expect(route([])).toEqual({ args: [], route: "launcher" });
    expect(route([], IN_THREAD)).toEqual({ args: ["--help"], route: "cli" });
    expect(route([], { BB_THREAD_ID: "" }).route).toBe("launcher");
  });

  it("keeps routing the same inside a thread for real commands", () => {
    expect(route(["status"], IN_THREAD).route).toBe("cli");
    expect(route(["stop"], IN_THREAD).route).toBe("launcher");
  });
});

describe("dispatchVbb", () => {
  it("runs only the runner its route names", async () => {
    const runCli = vi.fn(async () => undefined);
    const runLauncher = vi.fn(async () => undefined);

    await dispatchVbb({
      args: ["status"],
      env: NO_THREAD,
      runCli,
      runLauncher,
    });
    expect(runCli).toHaveBeenCalledWith(["status"]);
    expect(runLauncher).not.toHaveBeenCalled();

    await dispatchVbb({ args: ["stop"], env: NO_THREAD, runCli, runLauncher });
    expect(runLauncher).toHaveBeenCalledWith(["stop"]);
    expect(runCli).toHaveBeenCalledTimes(1);
  });
});

describe("launcher hints", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function toArguments(line: string): string[] {
    return line
      .replace(/\[[^\]]*\]/gu, "")
      .replace(/<[^>]*>/gu, "x")
      .trim()
      .split(/\s+/u)
      .slice(1);
  }

  it("parses every printed usage line under the vbb that prints it", () => {
    for (const line of BRAND_APP_USAGE_LINES) {
      expect(line.startsWith("vbb ")).toBe(true);
      const args = toArguments(line);
      expect(route(args).route, line).toBe("launcher");
      const parsed = parseLauncherArgs(args);
      expect(resolveBbAppCommand(parsed.positionals).kind, line).not.toBe(
        "invalid",
      );
    }
  });

  it("prints every usage line of the App section in the launcher help", async () => {
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });

    await runBbApp(["--help"]);

    const help = chunks.join("");
    for (const line of BRAND_APP_USAGE_LINES) {
      expect(help, line).toContain(`  ${line}\n`);
    }
    expect(help).not.toContain("bb-app");
  });
});
