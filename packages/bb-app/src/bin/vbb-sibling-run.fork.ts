import { spawn } from "node:child_process";
import { constants } from "node:os";

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
const FALLBACK_EXIT_CODE = 1;
const SIGNAL_EXIT_BASE = 128;

export function signalExitCode(signal: NodeJS.Signals): number {
  const number: number | undefined = constants.signals[signal];
  return number === undefined ? SIGNAL_EXIT_BASE : SIGNAL_EXIT_BASE + number;
}

export function runNodeScript(entry: string, args: string[]): Promise<number> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [entry, ...args], {
      env: process.env,
      stdio: "inherit",
    });
    const forward = (signal: NodeJS.Signals): void => {
      child.kill(signal);
    };
    for (const signal of FORWARDED_SIGNALS) {
      process.on(signal, forward);
    }
    const settle = (exitCode: number): void => {
      for (const signal of FORWARDED_SIGNALS) {
        process.off(signal, forward);
      }
      resolveRun(exitCode);
    };
    child.on("error", (error) => {
      process.stderr.write(`${error.message}\n`);
      settle(FALLBACK_EXIT_CODE);
    });
    child.on("exit", (code, signal) => {
      settle(
        code ?? (signal === null ? FALLBACK_EXIT_CODE : signalExitCode(signal)),
      );
    });
  });
}
