import {
  openInTargetRequestSchema,
  type HostDaemonOnlineRpcCommand,
} from "@bb/host-daemon-contract";
import type { TerminalHandoffRuntime } from "../terminal-handoff-runtime.fork.js";
import { WorkspaceOpenTargetError } from "@bb/local-open-targets";

export async function terminalHandoffTargets(runtime: TerminalHandoffRuntime) {
  return runtime.targets();
}

export async function terminalHandoffLaunch(
  runtime: TerminalHandoffRuntime,
  command: Extract<
    HostDaemonOnlineRpcCommand,
    { type: "host.terminal_handoff.launch" }
  >,
) {
  const request = openInTargetRequestSchema.parse({
    targetId: command.targetId,
    command: command.command,
    language: command.language,
    path: command.cwd,
    context: { kind: "local" },
    lineNumber: null,
    columnNumber: null,
  });
  try {
    const denied = await runtime.open(request, null, async () => ({
      ...request,
      context: { kind: "local" },
    }));
    return denied === null
      ? { status: "acknowledged" as const }
      : { status: "rejected" as const, ...denied };
  } catch (error) {
    if (
      error instanceof WorkspaceOpenTargetError &&
      (error.code === "path_not_found" || error.code === "path_not_openable")
    ) {
      return {
        status: "rejected" as const,
        code: error.code,
        message: error.message,
      };
    }
    throw error;
  }
}
