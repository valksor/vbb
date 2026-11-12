import {
  getThreadExecutionOverride,
  setProjectDefaultPermissionMode,
} from "@bb/db";
import type { Thread } from "@bb/domain";
import type { SendMessageRequest } from "@bb/server-contract";
import type { AppDeps } from "../../types.js";
import { resolveDispatchAuthor } from "./dispatch-author.js";
import { loadThreadExecutionDefaults } from "./project-execution-defaults.js";
import {
  buildExistingThreadExecutionInput,
  getStoredThreadExecutionOptions,
} from "./thread-execution-plan.js";
import { resolveMessageSenderThreadId } from "./thread-send.js";
import { wasThreadStartedInReusedEnvironment } from "./thread-startup-store.js";

interface RememberPermissionModeFromSendArgs {
  payload: SendMessageRequest;
  thread: Thread;
}

export function rememberPermissionModeFromSend(
  deps: Pick<AppDeps, "db" | "hub" | "providerRegistry">,
  args: RememberPermissionModeFromSendArgs,
): void {
  const { payload, thread } = args;
  if (payload.rememberPermissionMode !== true) return;
  const requested = buildExistingThreadExecutionInput(payload).permissionMode;
  if (requested === undefined || requested.source !== "explicit") return;
  const { initiator } = resolveDispatchAuthor({
    retrying: false,
    systemNotice: false,
    senderThreadId: resolveMessageSenderThreadId(deps, {
      ...(payload.senderThreadId !== undefined
        ? { senderThreadId: payload.senderThreadId }
        : {}),
      targetThread: thread,
    }),
    startedOnBehalfOf: null,
  });
  if (
    initiator !== "user" ||
    payload.originPluginId !== undefined ||
    thread.parentThreadId !== null ||
    wasThreadStartedInReusedEnvironment(deps.db, thread.id)
  ) {
    return;
  }
  const stored = getStoredThreadExecutionOptions(deps, thread);
  const defaults = loadThreadExecutionDefaults(deps, thread);
  const override = getThreadExecutionOverride(deps.db, thread.id);
  const model = override?.modelOverride ?? stored?.model ?? defaults.model;
  if (model === null) return;
  const changed = setProjectDefaultPermissionMode(deps.db, {
    projectId: thread.projectId,
    permissionMode: requested.value,
    execution: {
      providerId: thread.providerId,
      model,
      reasoningLevel:
        override?.reasoningLevelOverride ??
        stored?.reasoningLevel ??
        defaults.reasoningLevel,
      serviceTier: stored?.serviceTier ?? defaults.serviceTier,
    },
  });
  if (changed) {
    deps.hub.notifyProject(thread.projectId, ["project-updated"]);
  }
}
