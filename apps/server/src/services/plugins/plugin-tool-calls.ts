import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolCallResponse } from "@bb/domain";
import type { ServerLogger } from "../../types.js";

export const PLUGIN_TOOL_CALL_AWAITING_USER_RESULT_TEXT =
  "The request is shown to the user. A successful result will arrive separately. Do not ask again or assume an answer. Continue independent work; if blocked, briefly say what you are waiting for and end your turn.";

export interface RunPluginToolCallArgs {
  pluginId: string;
  threadId: string;
  callId: string;
  toolName: string;
  roundTrip: AbortSignal;
  invoke(signal: AbortSignal): Promise<ToolCallResponse>;
  onDetachedResult(response: ToolCallResponse): Promise<void>;
}

interface TrackedPluginToolCall {
  pluginId: string;
  threadId: string;
  callId: string;
  toolName: string;
  controller: AbortController;
  detachOnAbort: Array<() => boolean>;
  detachedForm: boolean;
  suppressedDelivery: DetachedDeliverySuppression | null;
  detachFormCall(): boolean;
  detachWith(response: ToolCallResponse): void;
}

export interface DetachedDeliverySuppression {
  interactionId: string;
  reason: string;
}

export interface AbortPluginToolCallsOptions {
  sparingDetachedForms?: boolean;
}

export interface ActivePluginToolCallHandle {
  armDetachOnAbort(detach: () => boolean): void;
  detachFormCall(): boolean;
  isFormDetached(): boolean;
  suppressDetachedDelivery(suppression: DetachedDeliverySuppression): void;
}

const activeCall = new AsyncLocalStorage<TrackedPluginToolCall>();

export function captureActivePluginToolCall(): ActivePluginToolCallHandle | null {
  const call = activeCall.getStore();
  if (call === undefined) return null;
  return {
    armDetachOnAbort: (detach) => {
      call.detachOnAbort.push(detach);
    },
    detachFormCall: () => call.detachFormCall(),
    isFormDetached: () => call.detachedForm,
    suppressDetachedDelivery: (suppression) => {
      call.suppressedDelivery = suppression;
    },
  };
}

function stubResponse(text: string): ToolCallResponse {
  return { success: true, contentItems: [{ type: "inputText", text }] };
}

export function detachActivePluginToolCallForUserInput(): void {
  activeCall
    .getStore()
    ?.detachWith(stubResponse(PLUGIN_TOOL_CALL_AWAITING_USER_RESULT_TEXT));
}

function failedToolCallResponse(
  toolName: string,
  error: unknown,
): ToolCallResponse {
  return {
    success: false,
    contentItems: [
      {
        type: "inputText",
        text: `Tool "${toolName}" failed: ${error instanceof Error ? error.message : String(error)}`,
      },
    ],
  };
}

export class PluginToolCallRegistry {
  private readonly calls = new Set<TrackedPluginToolCall>();
  private readonly logger: ServerLogger;

  constructor(args: { logger: ServerLogger }) {
    this.logger = args.logger;
  }

  run(args: RunPluginToolCallArgs): Promise<ToolCallResponse> {
    const controller = new AbortController();
    let detachWith: (response: ToolCallResponse) => void = () => undefined;
    let detachFormCall: () => boolean = () => false;
    const tracked: TrackedPluginToolCall = {
      pluginId: args.pluginId,
      threadId: args.threadId,
      callId: args.callId,
      toolName: args.toolName,
      controller,
      detachOnAbort: [],
      detachedForm: false,
      suppressedDelivery: null,
      detachFormCall: () => detachFormCall(),
      detachWith: (response) => detachWith(response),
    };
    this.calls.add(tracked);

    return new Promise<ToolCallResponse>((resolve) => {
      let detached = false;
      let settled = false;
      const detachInsteadOfAbort = (): boolean => {
        if (
          tracked.detachOnAbort.length === 0 ||
          settled ||
          detached ||
          controller.signal.aborted
        ) {
          return false;
        }
        let armedFormDetached = false;
        for (const detach of tracked.detachOnAbort) {
          try {
            if (detach()) armedFormDetached = true;
          } catch (error) {
            this.logger.warn(
              {
                err: error,
                threadId: args.threadId,
                callId: args.callId,
                tool: args.toolName,
              },
              "Failed to detach a held plugin interaction from an aborted tool call",
            );
          }
        }
        if (!armedFormDetached) return false;
        return detachFormCall();
      };
      detachFormCall = () => {
        if (tracked.detachedForm) return true;
        if (settled || detached || controller.signal.aborted) return false;
        tracked.detachedForm = true;
        detachWith(
          failedToolCallResponse(
            args.toolName,
            "the tool call was cancelled; its result will arrive as a message",
          ),
        );
        return true;
      };
      const abort = () => {
        if (detachInsteadOfAbort()) return;
        controller.abort(args.roundTrip.reason);
        settle(failedToolCallResponse(args.toolName, args.roundTrip.reason));
      };
      detachWith = (response) => {
        if (settled || detached || controller.signal.aborted) return;
        detached = true;
        args.roundTrip.removeEventListener("abort", abort);
        resolve(response);
      };

      const settle = (response: ToolCallResponse) => {
        if (settled) return;
        settled = true;
        args.roundTrip.removeEventListener("abort", abort);
        this.calls.delete(tracked);
        if (!detached) {
          resolve(response);
          return;
        }
        if (controller.signal.aborted) {
          this.logger.info(
            {
              threadId: args.threadId,
              callId: args.callId,
              tool: args.toolName,
              reason: controller.signal.reason,
            },
            "Dropped a detached plugin tool result after its thread or plugin went away",
          );
          return;
        }
        if (tracked.suppressedDelivery !== null) {
          this.logger.info(
            {
              threadId: args.threadId,
              callId: args.callId,
              tool: args.toolName,
              interactionId: tracked.suppressedDelivery.interactionId,
              reason: tracked.suppressedDelivery.reason,
            },
            "Dropped a detached plugin tool result because its form was cancelled or timed out",
          );
          return;
        }
        void args.onDetachedResult(response).catch((error: unknown) => {
          this.logger.warn(
            {
              err: error,
              threadId: args.threadId,
              callId: args.callId,
              tool: args.toolName,
            },
            "Failed to deliver a detached plugin tool result",
          );
        });
      };

      args.roundTrip.addEventListener("abort", abort, { once: true });
      if (args.roundTrip.aborted) {
        abort();
        return;
      }

      let invocation: Promise<ToolCallResponse>;
      try {
        invocation = activeCall.run(tracked, () =>
          args.invoke(controller.signal),
        );
      } catch (error) {
        invocation = Promise.reject(error);
      }
      invocation.then(settle, (error: unknown) => {
        settle(failedToolCallResponse(args.toolName, error));
      });
    });
  }

  abortForThreads(
    threadIds: readonly string[],
    reason: string,
    options?: AbortPluginToolCallsOptions,
  ): void {
    const ids = new Set(threadIds);
    for (const call of this.calls) {
      if (!ids.has(call.threadId)) continue;
      if (options?.sparingDetachedForms === true && call.detachedForm) {
        continue;
      }
      call.controller.abort(reason);
    }
  }

  abortDetachedFormsForThreads(
    threadIds: readonly string[],
    reason: string,
  ): void {
    const ids = new Set(threadIds);
    for (const call of this.calls) {
      if (ids.has(call.threadId) && call.detachedForm) {
        call.controller.abort(reason);
      }
    }
  }

  abortForPlugin(pluginId: string, reason: string): void {
    for (const call of this.calls) {
      if (call.pluginId === pluginId) call.controller.abort(reason);
    }
  }

  get size(): number {
    return this.calls.size;
  }
}

let registry: PluginToolCallRegistry | undefined;

export function setPluginToolCallRegistry(
  next: PluginToolCallRegistry | undefined,
): void {
  registry = next;
}

export function requirePluginToolCallRegistry(): PluginToolCallRegistry {
  if (!registry) {
    throw new Error("Plugin tool call registry is not installed");
  }
  return registry;
}

export function abortPluginToolCallsForThreads(
  threadIds: readonly string[],
  reason: string,
  options?: AbortPluginToolCallsOptions,
): void {
  registry?.abortForThreads(threadIds, reason, options);
}

export function abortDetachedPluginFormCallsForThreads(
  threadIds: readonly string[],
  reason: string,
): void {
  registry?.abortDetachedFormsForThreads(threadIds, reason);
}

export function abortPluginToolCallsForPlugin(
  pluginId: string,
  reason: string,
): void {
  registry?.abortForPlugin(pluginId, reason);
}
