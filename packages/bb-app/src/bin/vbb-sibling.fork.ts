#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { BRAND_NO_LAUNCHER_MESSAGE } from "@bb/config/brand";
import { dispatchVbb } from "../vbb-dispatch.fork.js";
import { runNodeScript } from "./vbb-sibling-run.fork.js";

function firstExisting(candidates: string[]): string | null {
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

const ownDirectory = dirname(realpathSync(process.argv[1] ?? ""));
const cliEntry = firstExisting([
  join(ownDirectory, "bb"),
  join(ownDirectory, "index.js"),
]);
const launcherEntry = firstExisting([
  join(ownDirectory, "..", "..", "dist", "bb-app.js"),
  join(
    ownDirectory,
    "..",
    "..",
    "..",
    "packages",
    "bb-app",
    "dist",
    "bb-app.js",
  ),
]);

void dispatchVbb({
  args: process.argv.slice(2),
  env: process.env,
  runCli: async (args) => {
    if (cliEntry === null) {
      process.stderr.write("The vbb command line entry is missing.\n");
      process.exitCode = 1;
      return;
    }
    process.exitCode = await runNodeScript(cliEntry, args);
  },
  runLauncher: async (args) => {
    if (launcherEntry === null) {
      process.stderr.write(`${BRAND_NO_LAUNCHER_MESSAGE}\n`);
      process.exitCode = 1;
      return;
    }
    process.exitCode = await runNodeScript(launcherEntry, args);
  },
});
