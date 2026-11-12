#!/usr/bin/env node
import { runBbApp, runBbCli, runLauncherEntry } from "../launcher.js";
import { dispatchVbb } from "../vbb-dispatch.fork.js";

runLauncherEntry(() =>
  dispatchVbb({
    args: process.argv.slice(2),
    env: process.env,
    runCli: (args) => runBbCli(args),
    runLauncher: (args) => runBbApp(args),
  }),
);
