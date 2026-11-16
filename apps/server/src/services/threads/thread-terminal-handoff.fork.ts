import type { DynamicTool, ToolCallResponse } from "@bb/domain";
import { createTerminalHandoffRequestSchema } from "@bb/server-contract";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { createTerminalHandoff } from "../terminals/terminal-handoffs.fork.js";
import { getActiveTurnId } from "./thread-events.js";

export const TERMINAL_HANDOFF_TOOL_NAME = "bb_request_terminal_command";
export const TERMINAL_HANDOFF_TOOL: DynamicTool = {
  name: TERMINAL_HANDOFF_TOOL_NAME,
  description:
    "Request user execution of an authorized shell command in a desktop terminal. Use this tool when a command requires interactive input. The user reviews and launches the command. Completion arrives in a separate system message.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string" },
      language: { type: "string", enum: ["sh", "bash", "zsh", "shell"] },
      cwd: { type: "string" },
      reason: { type: "string" },
    },
    required: ["command", "language", "cwd", "reason"],
    additionalProperties: false,
  },
  presentation: {
    label: {
      pending: "Waiting for terminal command",
      completed: "Requested terminal command",
    },
    icon: { glyph: "Terminal" },
  },
};

export function handleTerminalHandoffToolCall(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: { threadId: string; turnId: string; callId: string; input: unknown },
): ToolCallResponse {
  const respond = (success: boolean, text: string): ToolCallResponse => ({
    success,
    contentItems: [{ type: "inputText", text }],
  });
  if (getActiveTurnId(deps, args.threadId) !== args.turnId)
    return respond(
      false,
      "This terminal handoff request belongs to an inactive turn.",
    );
  const parsed = createTerminalHandoffRequestSchema.safeParse(args.input);
  if (!parsed.success)
    return respond(false, "Could not create the terminal handoff.");
  try {
    const handoff = createTerminalHandoff(deps, {
      threadId: args.threadId,
      callerThreadId: args.threadId,
      source: { callId: args.callId, turnId: args.turnId },
      ...parsed.data,
    });
    if (handoff.status === "resolved")
      return respond(
        true,
        `Terminal handoff ${handoff.id} already has a user-reported outcome. Verify the requested effect before reporting success.`,
      );
    if (handoff.status === "interrupted")
      return respond(
        true,
        `Terminal handoff ${handoff.id} was cancelled. Do not repeat this request.`,
      );
    return respond(
      true,
      `Terminal handoff ${handoff.id} is waiting for the user. End this turn. Its result will arrive in a separate system message. Do not repeat this request or claim command success.`,
    );
  } catch (error) {
    if (error instanceof ApiError) return respond(false, error.body.message);
    deps.logger.error(
      { err: error, threadId: args.threadId, callId: args.callId },
      "Terminal handoff tool failed",
    );
    return respond(false, "Could not create the terminal handoff.");
  }
}
