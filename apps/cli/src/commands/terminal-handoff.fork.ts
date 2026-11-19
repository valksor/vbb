import { Option, type Command } from "commander";
import type {
  TerminalHandoffInteraction,
  TerminalHandoffResolution,
} from "@bb/domain";
import { action, CliUsageError } from "../action.js";
import { createCliBbSdk } from "../client.js";
import { outputJson } from "../command-result.js";
import { readRunCommandText } from "./run-in-terminal.js";

interface JsonOptions {
  json?: boolean;
}
interface CreateOptions extends JsonOptions {
  thread: string;
  cwd: string;
  language: "sh" | "bash" | "zsh" | "shell";
  reason: string;
}
interface RunOptions extends JsonOptions {
  target?: string;
  again?: boolean;
}
interface ResolveOptions extends JsonOptions {
  outcome: string;
  details?: string;
}

export function registerTerminalHandoffCommands(
  program: Command,
  getUrl: () => string,
): void {
  const group = program
    .command("terminal-handoff")
    .description("Manage terminal handoffs");
  group
    .command("create <command-file>")
    .description("Create a terminal handoff")
    .requiredOption("--thread <id>", "Thread ID")
    .requiredOption("--cwd <absolute-path>", "Working directory")
    .addOption(
      new Option("--language <language>", "Shell language")
        .choices(["sh", "bash", "zsh", "shell"])
        .makeOptionMandatory(),
    )
    .requiredOption("--reason <text>", "Reason for the handoff")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (source: string, opts: CreateOptions) => {
        const handoff = await createCliBbSdk(getUrl()).terminalHandoffs.create({
          threadId: opts.thread,
          command: await readRunCommandText(source),
          cwd: opts.cwd,
          language: opts.language,
          reason: opts.reason,
        });
        if (outputJson(opts, handoff)) return;
        console.log(`Created terminal handoff ${handoff.id}.`);
      }),
    );
  group
    .command("show <id>")
    .description("Show a terminal handoff")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (handoffId: string, opts: JsonOptions) => {
        const handoff = await createCliBbSdk(getUrl()).terminalHandoffs.get({
          handoffId,
        });
        if (outputJson(opts, handoff)) return;
        printHandoff(handoff);
      }),
    );
  group
    .command("run <id>")
    .description("Send a handoff command to a terminal")
    .option("--target <id>", "Terminal target ID")
    .option("--again", "Launch again after acknowledgement or uncertainty")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (handoffId: string, opts: RunOptions) => {
        const handoff = await createCliBbSdk(getUrl()).terminalHandoffs.launch({
          handoffId,
          targetId: opts.target,
          again: opts.again,
        });
        if (outputJson(opts, handoff)) return;
        const launch = handoff.payload.launch;
        if (launch.state === "acknowledged")
          console.log(
            `Command sent to ${launch.targetLabel}. Completion is not confirmed.`,
          );
      }),
    );
  group
    .command("resolve <id>")
    .description("Report a terminal command outcome")
    .requiredOption("--outcome <outcome>", "completed, failed, or cancelled")
    .option("--details <text>", "Optional failure details")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (handoffId: string, opts: ResolveOptions) => {
        let resolution: TerminalHandoffResolution;
        if (opts.outcome === "failed") {
          resolution = {
            kind: "terminal_command_outcome",
            outcome: "failed",
            ...(opts.details === undefined ? {} : { details: opts.details }),
          };
        } else if (
          (opts.outcome === "completed" || opts.outcome === "cancelled") &&
          opts.details === undefined
        ) {
          resolution = {
            kind: "terminal_command_outcome",
            outcome: opts.outcome,
          };
        } else {
          throw new CliUsageError({
            code: "invalid_value",
            hint: null,
            message:
              opts.details !== undefined &&
              (opts.outcome === "completed" || opts.outcome === "cancelled")
                ? "Failure details are only available for a failed outcome."
                : "Choose completed, failed, or cancelled.",
          });
        }
        const handoff = await createCliBbSdk(getUrl()).terminalHandoffs.resolve(
          { handoffId, ...resolution },
        );
        if (outputJson(opts, handoff)) return;
        console.log(
          `Terminal handoff ${handoff.id} resolved as ${resolution.outcome}.`,
        );
      }),
    );
}

function printHandoff(handoff: TerminalHandoffInteraction): void {
  const { payload } = handoff;
  console.log(
    `Handoff: ${handoff.id}\nStatus: ${handoff.status}\nCommand: ${payload.command}\nDirectory: ${payload.cwd}\nMachine: ${payload.hostId}\nShell: ${payload.language}\nReason: ${payload.reason}\nTerminal: ${payload.launch.state === "unattempted" ? "First available terminal" : payload.launch.targetLabel}\nLaunch state: ${payload.launch.state}`,
  );
  if (payload.launch.state === "failed") {
    console.log(`Launch error: ${payload.launch.errorMessage}`);
  }
  if (handoff.resolution) {
    console.log(`Outcome: ${handoff.resolution.outcome}`);
    if (
      handoff.resolution.outcome === "failed" &&
      handoff.resolution.details !== undefined
    ) {
      console.log(`Failure details: ${handoff.resolution.details}`);
    }
  }
}
