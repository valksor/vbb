import {
  isStandaloneBuiltinClearCommand,
  isStandaloneBuiltinCompactCommand,
  type Thread,
} from "@bb/domain";
import type {
  SendMessageRequest,
  SendMessageResponse,
} from "@bb/server-contract";
import { ApiError } from "../../errors.js";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { attemptDispatch } from "./dispatch-attempt.js";
import { requireThreadCommandEnvironment } from "./thread-command-environment.js";
import { assertThreadHostAcceptsWork } from "./thread-host-admission.js";
import { runWithTurnTrace } from "../system/turn-trace.js";
import { assertProviderAcceptsPromptActions } from "../providers/provider-plan-command.js";
import { clearEnterWorktreeContinuationsAfterSend } from "./worktree-promotion.js";
import { rememberPermissionModeFromSend } from "./remember-permission-mode.js";

interface AcceptThreadSendRequestArgs {
  payload: SendMessageRequest;
  thread: Thread;
}

function validateConditionalThreadSend(payload: SendMessageRequest): void {
  if (payload.experimental_requireIdleUserQueue) {
    if (
      payload.mode !== "start" ||
      payload.sendAt !== undefined ||
      payload.compactFirst !== undefined
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        "Use an immediate start send with experimental_requireIdleUserQueue.",
      );
    }
    if (
      isStandaloneBuiltinClearCommand(payload.input) ||
      isStandaloneBuiltinCompactCommand(payload.input)
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        "This operation cannot use experimental_requireIdleUserQueue.",
      );
    }
  }
}

export async function acceptThreadSendRequest(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: AcceptThreadSendRequestArgs,
): Promise<SendMessageResponse> {
  validateConditionalThreadSend(args.payload);
  assertThreadHostAcceptsWork(deps.db, args.thread);
  assertProviderAcceptsPromptActions(deps.providerRegistry, {
    input: args.payload.input,
    providerId: args.thread.providerId,
  });
  const { compactFirst, ...request } = args.payload;
  if (isStandaloneBuiltinClearCommand(request.input)) {
    if (compactFirst) throwInvalidCompactFirst("cannot clear the context");
    const environment = await requireThreadCommandEnvironment(deps, {
      thread: args.thread,
    });
    const outcome = await attemptDispatch(deps, {
      thread: args.thread,
      payload: request,
      source: { kind: "operation", environment },
      queuePayload: { kind: "inline" },
      pluginSubmission: null,
      systemNotice: null,
      origin: null,
      originPluginId: null,
      startedOnBehalfOf: null,
      trigger: "user",
    });
    clearEnterWorktreeContinuationsAfterSend(deps, args.thread.id);
    return {
      ok: true,
      delivery: "sent",
      messageSequence:
        outcome.kind === "dispatched" ? outcome.messageSequence : null,
    };
  }

  if (compactFirst) {
    if (isStandaloneBuiltinCompactCommand(request.input)) {
      throwInvalidCompactFirst("needs a message to send after compacting");
    }
    if (request.sendAt !== undefined) {
      throwInvalidCompactFirst("cannot be scheduled with sendAt");
    }
    if (request.mode === "steer") {
      throwInvalidCompactFirst("cannot steer a turn");
    }
  }
  const payload: SendMessageRequest = compactFirst
    ? { ...request, mode: "queue-if-active", compactFirst }
    : request;

  const outcome = await runWithTurnTrace(
    deps,
    { threadId: args.thread.id },
    () =>
      attemptDispatch(deps, {
        thread: args.thread,
        payload,
        source: { kind: "inline" },
        queuePayload: { kind: "inline" },
        pluginSubmission: payload.pluginSubmission ?? null,
        systemNotice: null,
        origin: payload.originPluginId === undefined ? null : "plugin",
        originPluginId: payload.originPluginId ?? null,
        startedOnBehalfOf: null,
        trigger: "user",
      }),
  );
  rememberPermissionModeFromSend(deps, { payload, thread: args.thread });
  if (outcome.kind === "dispatched") {
    clearEnterWorktreeContinuationsAfterSend(deps, args.thread.id);
    return {
      ok: true,
      delivery: "sent",
      messageSequence: outcome.messageSequence,
    };
  }
  return {
    ok: true,
    delivery: "queued",
    queuedMessage: outcome.entry,
  };
}

function throwInvalidCompactFirst(reason: string): never {
  throw new ApiError(400, "invalid_request", `compactFirst ${reason}`);
}
