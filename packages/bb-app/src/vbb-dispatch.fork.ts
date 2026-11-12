import { parseArgs } from "node:util";
import {
  LAUNCHER_COMMAND_NAMES,
  LAUNCHER_PARSE_OPTIONS,
} from "./launcher-commands.fork.js";

const HELP_ARGUMENTS: ReadonlySet<string> = new Set(["help", "-h", "--help"]);
const VERSION_ARGUMENTS: ReadonlySet<string> = new Set(["-V", "--version"]);
const COMBINED_HELP_ARGUMENT = "--help";

export type VbbRoute = "cli" | "launcher";

export interface VbbRouteResult {
  args: string[];
  route: VbbRoute;
}

export function routeVbbArguments(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): VbbRouteResult {
  const first = args[0];
  if (first === undefined) {
    return env.BB_THREAD_ID === undefined || env.BB_THREAD_ID === ""
      ? { args: [], route: "launcher" }
      : { args: [COMBINED_HELP_ARGUMENT], route: "cli" };
  }
  if (HELP_ARGUMENTS.has(first) || VERSION_ARGUMENTS.has(first)) {
    return { args: [...args], route: "cli" };
  }
  const parsed = parseArgs({
    allowPositionals: true,
    args: [...args],
    options: LAUNCHER_PARSE_OPTIONS,
    strict: false,
  });
  const command = parsed.positionals[0];
  if (command !== undefined) {
    return {
      args: [...args],
      route: LAUNCHER_COMMAND_NAMES.includes(command) ? "launcher" : "cli",
    };
  }
  const onlyLauncherOptions = Object.keys(parsed.values).every(
    (name) => name in LAUNCHER_PARSE_OPTIONS,
  );
  return { args: [...args], route: onlyLauncherOptions ? "launcher" : "cli" };
}

export interface DispatchVbbArgs {
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  runCli: (args: string[]) => Promise<void>;
  runLauncher: (args: string[]) => Promise<void>;
}

export async function dispatchVbb(args: DispatchVbbArgs): Promise<void> {
  const routed = routeVbbArguments(args.args, args.env);
  if (routed.route === "launcher") {
    await args.runLauncher(routed.args);
    return;
  }
  await args.runCli(routed.args);
}
