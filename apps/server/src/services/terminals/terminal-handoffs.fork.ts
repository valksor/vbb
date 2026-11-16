import { randomUUID } from "node:crypto";
import {
  createPendingInteraction,
  getEnvironment,
  getPendingInteraction,
  getTerminalHandoffByCall,
  getThread,
  setPendingInteractionResolved,
  updateTerminalHandoffPayload,
  type DbTransaction,
} from "@bb/db";
import {
  isTerminalHandoffInteraction,
  terminalHandoffResolutionSchema,
  type TerminalHandoffInteraction,
  type TerminalHandoffPayload,
  type TerminalHandoffResolution,
} from "@bb/domain";
import {
  createTerminalHandoffRequestSchema,
  type CreateTerminalHandoffRequest,
} from "@bb/server-contract";
import { NotificationBuffer } from "../lib/notification-buffer.js";
import { pendingInteractionResolutionEquals } from "../interactions/pending-interaction-validation.js";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import {
  callHostOnlineRpcForWork,
  callHostRetryableOnlineRpc,
  isHostUnavailableApiError,
} from "../hosts/online-rpc.js";
import { toPendingInteraction } from "../interactions/pending-interaction-serialization.js";
import { appendPendingInteractionTimelineEventInTransaction } from "../interactions/pending-interaction-timeline.js";
import { notifyInteractionChanged } from "../interactions/pending-interactions.js";
import { buildExecutionOptions } from "../threads/thread-commands.js";
import {
  dispatchQueuedParentSystemMessage,
  enqueueParentSystemMessageInTransaction,
} from "../threads/parent-system-messages.js";

type HandoffDeps = LoggedPendingInteractionWorkSessionDeps;
type CommandInput = CreateTerminalHandoffRequest;
type Identity = { threadId: string; callerThreadId: string | null };
const RPC_TIMEOUT_MS = 30_000;

function assertCaller(identity: Identity): void {
  if (
    identity.callerThreadId !== null &&
    identity.callerThreadId !== identity.threadId
  ) {
    throw new ApiError(
      403,
      "invalid_request",
      "The terminal handoff does not belong to this thread.",
    );
  }
}

function publishInTransaction(
  tx: DbTransaction,
  notifications: NotificationBuffer,
  interaction: TerminalHandoffInteraction,
): void {
  const deps = { db: tx, hub: notifications };
  appendPendingInteractionTimelineEventInTransaction(deps, interaction);
  notifyInteractionChanged({ deps, threadId: interaction.threadId });
}

function writableThread(
  deps: { db: HandoffDeps["db"] | DbTransaction },
  threadId: string,
) {
  const thread = getThread(deps.db, threadId);
  if (!thread || thread.deletedAt !== null || thread.archivedAt !== null) {
    throw new ApiError(404, "invalid_request", "Terminal handoff not found.");
  }
  return thread;
}

function binding(
  deps: { db: HandoffDeps["db"] | DbTransaction },
  threadId: string,
) {
  const thread = writableThread(deps, threadId);
  const environment = thread?.environmentId
    ? getEnvironment(deps.db, thread.environmentId)
    : null;
  if (!environment) {
    throw new ApiError(404, "invalid_request", "Terminal handoff not found.");
  }
  return { environmentId: environment.id, hostId: environment.hostId };
}

export function getTerminalHandoff(
  deps: HandoffDeps,
  args: Identity & { id: string },
): TerminalHandoffInteraction {
  assertCaller(args);
  const row = getPendingInteraction(deps.db, args.id);
  if (row === null || row.threadId !== args.threadId) {
    throw new ApiError(404, "invalid_request", "Terminal handoff not found.");
  }
  const interaction = toPendingInteraction(row);
  if (!isTerminalHandoffInteraction(interaction)) {
    throw new ApiError(404, "invalid_request", "Terminal handoff not found.");
  }
  return interaction;
}

export function createTerminalHandoff(
  deps: HandoffDeps,
  args: Identity & CommandInput & { source: TerminalHandoffPayload["source"] },
): TerminalHandoffInteraction {
  assertCaller(args);
  if ((args.callerThreadId === null) !== (args.source === null)) {
    throw new ApiError(
      400,
      "invalid_request",
      "Could not create the terminal handoff.",
    );
  }
  const notifications = new NotificationBuffer();
  const result = deps.db.transaction(
    (tx) => {
      writableThread({ db: tx }, args.threadId);
      if (args.source !== null) {
        const existing = getTerminalHandoffByCall(tx, {
          threadId: args.threadId,
          ...args.source,
        });
        if (existing !== null) {
          const interaction = toPendingInteraction(existing);
          if (!isTerminalHandoffInteraction(interaction))
            throw new ApiError(
              500,
              "internal_error",
              "Could not create the terminal handoff.",
            );
          const old = interaction.payload;
          if (
            old.command !== args.command ||
            old.language !== args.language ||
            old.cwd !== args.cwd ||
            old.reason !== args.reason
          ) {
            throw new ApiError(
              409,
              "invalid_request",
              "This tool call already requested a different command.",
            );
          }
          assertBinding({ db: tx }, interaction);
          return interaction;
        }
      }
      if (
        !createTerminalHandoffRequestSchema.safeParse({
          command: args.command,
          language: args.language,
          cwd: args.cwd,
          reason: args.reason,
        }).success
      ) {
        throw new ApiError(
          400,
          "invalid_request",
          "Could not create the terminal handoff.",
        );
      }
      const threadBinding = binding({ db: tx }, args.threadId);
      const row = createPendingInteraction(tx, {
        originKind: "core",
        turnId: null,
        threadId: args.threadId,
        payload: {
          kind: "terminal_command",
          command: args.command,
          language: args.language,
          cwd: args.cwd,
          reason: args.reason,
          source: args.source,
          ...threadBinding,
          launch: { state: "unattempted" },
        },
      });
      const interaction = toPendingInteraction(row);
      if (!isTerminalHandoffInteraction(interaction))
        throw new ApiError(
          500,
          "internal_error",
          "Could not create the terminal handoff.",
        );
      publishInTransaction(tx, notifications, interaction);
      return interaction;
    },
    { behavior: "immediate" },
  );
  notifications.flushInto(deps.hub);
  return result;
}

function assertBinding(
  deps: { db: HandoffDeps["db"] | DbTransaction },
  interaction: TerminalHandoffInteraction,
): void {
  const thread = writableThread(deps, interaction.threadId);
  const environment = thread.environmentId
    ? getEnvironment(deps.db, thread.environmentId)
    : null;
  if (
    environment?.id !== interaction.payload.environmentId ||
    environment.hostId !== interaction.payload.hostId
  ) {
    throw new ApiError(
      409,
      "invalid_request",
      "The thread environment changed. Create a new terminal handoff.",
    );
  }
}

export async function getTerminalHandoffTargets(
  deps: HandoffDeps,
  args: Identity & { id: string },
) {
  const interaction = getTerminalHandoff(deps, args);
  assertBinding(deps, interaction);
  try {
    return await callHostRetryableOnlineRpc(deps, {
      hostId: interaction.payload.hostId,
      timeoutMs: RPC_TIMEOUT_MS,
      command: { type: "host.terminal_handoff.targets" },
    });
  } catch (error) {
    if (isHostUnavailableApiError(error)) {
      throw new ApiError(
        502,
        "host_unavailable",
        "The execution machine is disconnected. Reconnect it before running this command.",
      );
    }
    throw error;
  }
}

function assertLaunchEligible(
  interaction: TerminalHandoffInteraction,
  again: boolean,
): void {
  if (interaction.status !== "pending")
    throw new ApiError(
      409,
      "invalid_request",
      "This terminal handoff is already resolved.",
    );
  if (interaction.payload.launch.state === "launching")
    throw new ApiError(
      409,
      "invalid_request",
      "This command is already opening in a terminal.",
    );
  if (
    !again &&
    (interaction.payload.launch.state === "acknowledged" ||
      interaction.payload.launch.state === "uncertain")
  )
    throw new ApiError(
      409,
      "invalid_request",
      "This command may already have run. Run it again?",
    );
}

export async function launchTerminalHandoff(
  deps: HandoffDeps,
  args: Identity & { id: string; targetId?: string; again: boolean },
): Promise<TerminalHandoffInteraction> {
  if (args.callerThreadId !== null)
    throw new ApiError(
      403,
      "invalid_request",
      "Only the user can launch this terminal handoff.",
    );
  const initial = getTerminalHandoff(deps, args);
  assertLaunchEligible(initial, args.again);
  assertBinding(deps, initial);
  const targets = await getTerminalHandoffTargets(deps, args);
  if (!targets.enabled)
    throw new ApiError(
      409,
      "run_command_disabled",
      "Command launching is disabled on the execution machine. Enable it before running this command.",
    );
  const target = targets.targets.find(
    (item) =>
      item.kind === "terminal" &&
      item.capabilities.runCommand === true &&
      (args.targetId === undefined || item.id === args.targetId),
  );
  if (!target)
    throw new ApiError(
      409,
      "target_unavailable",
      "No supported terminal is available on the execution machine.",
    );
  const attemptId = randomUUID();
  const claimNotifications = new NotificationBuffer();
  const claimed = deps.db.transaction(
    (tx) => {
      const row = getPendingInteraction(tx, args.id);
      if (row === null)
        throw new ApiError(
          404,
          "invalid_request",
          "Terminal handoff not found.",
        );
      const current = toPendingInteraction(row);
      if (
        !isTerminalHandoffInteraction(current) ||
        current.threadId !== args.threadId
      )
        throw new ApiError(
          404,
          "invalid_request",
          "Terminal handoff not found.",
        );
      assertLaunchEligible(current, args.again);
      assertBinding({ db: tx }, current);
      const payload = {
        ...current.payload,
        launch: {
          state: "launching" as const,
          attemptId,
          targetId: target.id,
          targetLabel: target.label,
        },
      };
      const updated = updateTerminalHandoffPayload(tx, {
        id: row.id,
        previousPayload: row.payload,
        payload: JSON.stringify(payload),
      });
      if (!updated)
        throw new ApiError(
          409,
          "invalid_request",
          "This command is already opening in a terminal.",
        );
      const interaction = toPendingInteraction(updated);
      if (!isTerminalHandoffInteraction(interaction))
        throw new ApiError(
          500,
          "internal_error",
          "Could not open the terminal.",
        );
      publishInTransaction(tx, claimNotifications, interaction);
      return { row: updated, payload };
    },
    { behavior: "immediate" },
  );
  const claiming = toPendingInteraction(claimed.row);
  if (!isTerminalHandoffInteraction(claiming))
    throw new ApiError(500, "internal_error", "Could not open the terminal.");
  claimNotifications.flushInto(deps.hub);
  let launch: TerminalHandoffPayload["launch"];
  try {
    const result = await callHostOnlineRpcForWork(deps, {
      hostId: claiming.payload.hostId,
      timeoutMs: RPC_TIMEOUT_MS,
      command: {
        type: "host.terminal_handoff.launch",
        command: claiming.payload.command,
        language: claiming.payload.language,
        cwd: claiming.payload.cwd,
        targetId: target.id,
      },
    });
    launch =
      result.status === "acknowledged"
        ? { ...claimed.payload.launch, state: "acknowledged" }
        : {
            ...claimed.payload.launch,
            state: "failed",
            errorCode: result.code,
            errorMessage: result.message,
          };
  } catch (error) {
    deps.logger.error(
      { err: error, threadId: args.threadId, handoffId: args.id },
      "Terminal handoff launch failed",
    );
    launch =
      error instanceof ApiError && error.body.code === "work_quiesced"
        ? {
            ...claimed.payload.launch,
            state: "failed",
            errorCode: error.body.code,
            errorMessage: error.body.message,
          }
        : { ...claimed.payload.launch, state: "uncertain" };
  }
  const resultNotifications = new NotificationBuffer();
  const updated = deps.db.transaction(
    (tx) => {
      const row = updateTerminalHandoffPayload(tx, {
        id: args.id,
        previousPayload: claimed.row.payload,
        payload: JSON.stringify({ ...claimed.payload, launch }),
      });
      if (row) {
        const interaction = toPendingInteraction(row);
        if (!isTerminalHandoffInteraction(interaction))
          throw new ApiError(
            500,
            "internal_error",
            "Could not open the terminal.",
          );
        publishInTransaction(tx, resultNotifications, interaction);
      }
      return row;
    },
    { behavior: "immediate" },
  );
  resultNotifications.flushInto(deps.hub);
  const final = updated
    ? toPendingInteraction(updated)
    : getTerminalHandoff(deps, args);
  if (!isTerminalHandoffInteraction(final))
    throw new ApiError(500, "internal_error", "Could not open the terminal.");
  if (launch.state === "failed")
    throw new ApiError(502, launch.errorCode, launch.errorMessage, {
      details: final,
    });
  if (launch.state === "uncertain")
    throw new ApiError(
      502,
      "terminal_handoff_launch_failed",
      "BB could not confirm whether the command started. Check the terminal before running it again.",
      { details: final },
    );
  if (final.status !== "pending")
    throw new ApiError(
      502,
      "terminal_handoff_launch_failed",
      "Could not open the terminal.",
      { details: final },
    );
  return final;
}

export async function resolveTerminalHandoff(
  deps: HandoffDeps,
  args: Identity & { id: string; resolution: TerminalHandoffResolution },
): Promise<TerminalHandoffInteraction> {
  if (args.callerThreadId !== null)
    throw new ApiError(
      403,
      "invalid_request",
      "Only the user can report the command outcome.",
    );
  const resolution = terminalHandoffResolutionSchema.parse(args.resolution);
  const current = getTerminalHandoff(deps, args);
  if (current.status === "resolved") {
    if (pendingInteractionResolutionEquals(current.resolution, resolution))
      return current;
    throw new ApiError(
      409,
      "invalid_request",
      "This terminal handoff is already resolved.",
    );
  }
  if (current.status !== "pending")
    throw new ApiError(
      409,
      "invalid_request",
      "This terminal handoff is already resolved.",
    );
  if (current.payload.launch.state === "launching")
    throw new ApiError(
      409,
      "invalid_request",
      "This command is already opening in a terminal.",
    );
  writableThread(deps, current.threadId);
  const execution =
    current.payload.source === null
      ? null
      : await buildExecutionOptions(deps, {}, { threadId: current.threadId });
  const notifications = new NotificationBuffer();
  const result = deps.db.transaction(
    (tx) => {
      const row = getPendingInteraction(tx, args.id);
      if (!row)
        throw new ApiError(
          404,
          "invalid_request",
          "Terminal handoff not found.",
        );
      const latest = toPendingInteraction(row);
      if (!isTerminalHandoffInteraction(latest))
        throw new ApiError(
          404,
          "invalid_request",
          "Terminal handoff not found.",
        );
      if (
        latest.status === "resolved" &&
        pendingInteractionResolutionEquals(latest.resolution, resolution)
      )
        return { interaction: latest, queued: null, changed: false };
      if (latest.status !== "pending")
        throw new ApiError(
          409,
          "invalid_request",
          "This terminal handoff is already resolved.",
        );
      if (latest.payload.launch.state === "launching")
        throw new ApiError(
          409,
          "invalid_request",
          "This command is already opening in a terminal.",
        );
      writableThread({ db: tx }, latest.threadId);
      const updated = setPendingInteractionResolved(tx, {
        id: latest.id,
        resolution: JSON.stringify(resolution),
      });
      if (!updated)
        throw new ApiError(
          409,
          "invalid_request",
          "This terminal handoff is already resolved.",
        );
      const interaction = toPendingInteraction(updated);
      if (!isTerminalHandoffInteraction(interaction))
        throw new ApiError(
          500,
          "internal_error",
          "Could not resolve the terminal handoff.",
        );
      let queued = null;
      if (execution !== null) {
        const message =
          resolution.outcome === "completed"
            ? "You reported that the command finished."
            : resolution.outcome === "failed"
              ? "You reported that the command failed."
              : "Terminal handoff cancelled.";
        queued = enqueueParentSystemMessageInTransaction(
          tx,
          {
            parentThreadId: latest.threadId,
            input: [
              {
                type: "text",
                text: `${JSON.stringify({ handoffId: latest.id, ...resolution })}\n${message}\nThe user reported this command outcome. Verify the requested effect before reporting success.`,
                mentions: [],
              },
            ],
            systemMessageKind: "tool-result-delivered",
            systemMessageSubject: {
              kind: "tool-call",
              toolName: "bb_request_terminal_command",
              suppress: false,
            },
          },
          execution,
        );
        if (queued === null)
          throw new ApiError(
            409,
            "invalid_request",
            "Could not resolve the terminal handoff.",
          );
      }
      publishInTransaction(tx, notifications, interaction);
      return { interaction, queued, changed: true };
    },
    { behavior: "immediate" },
  );
  notifications.flushInto(deps.hub);
  if (result.changed && result.queued !== null) {
    await dispatchQueuedParentSystemMessage(deps, result.queued);
  }
  return result.interaction;
}
