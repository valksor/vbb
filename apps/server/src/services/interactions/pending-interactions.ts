import {
  createPendingInteraction,
  getActivePendingInteractionForThread,
  hasTurnBoundActivePendingInteractionForThread,
  getEnvironment,
  getPendingInteraction,
  getPendingInteractionByProviderRequest,
  getThread,
  hasStoredTurnCompleted,
  hasStoredTurnStarted,
  interruptPendingInteractionsForThreadIds,
  interruptPendingInteractionsForThreads,
  interruptPendingInteractionsForPlugin,
  listActiveCorePendingInteractions,
  listActivePluginPendingInteractions,
  listPendingInteractionsByThread,
  setPendingInteractionInterrupted,
  setPendingInteractionResolved,
  setPendingInteractionResolving,
  type CreatePendingInteractionInput,
  updateTerminalHandoffPayload,
  type PendingInteractionRow,
  type DbNotifier,
  type DbTransaction,
} from "@bb/db";
import { NotificationBuffer } from "../lib/notification-buffer.js";
import {
  isApprovalPendingInteractionPayload,
  isApprovalPendingInteractionResolution,
  isCorePendingInteraction,
  isTerminalHandoffInteraction,
  isPluginExtensionInteractionRequestPayload,
  isPluginExtensionPendingInteraction,
  isPluginPendingInteraction,
  parseExtensionKind,
  pluginInteractionDescriptionSchema,
  type JsonValue,
  type PendingInteraction,
  type PluginInteractionDescription,
  type ThreadEventItemPresentation,
  type PendingInteractionCreate,
  type ApprovalPendingInteractionPayload,
  type ApprovalPendingInteractionResolution,
  type PendingInteractionResolution,
  type Thread,
  type ThreadChangeMetadata,
} from "@bb/domain";
import type { HostDaemonCommand } from "@bb/host-daemon-contract";
import type { CommandResultReportForType } from "../../internal/command-result-side-effects.js";
import { ApiError } from "../../errors.js";
import type {
  AppDeps,
  LoggedWorkSessionDeps,
  ServerLogger,
} from "../../types.js";
import type { PluginInteractionRequest } from "@get-bb/plugin-sdk";
import { productionErrorLogFields } from "../lib/error-log-fields.js";
import {
  threadEnvironmentUnavailableDetails,
  throwThreadEnvironmentUnavailable,
} from "../lib/lifecycle-api-errors.js";
import {
  appendPendingInteractionTimelineEvent,
  appendPendingInteractionTimelineEventInTransaction,
} from "./pending-interaction-timeline.js";
import {
  PendingInteractionSerializationError,
  toPendingInteraction,
} from "./pending-interaction-serialization.js";
import {
  assertPluginAnswerOriginAllowed,
  type PluginAnswerOrigin,
} from "./pending-interactions-app-answer.fork.js";
import {
  detachedFormIdsForThreads,
  detachInteractionFromTurn,
  detachInteractionRowInTransaction,
  optedInFormIdsForThreads,
  optedInHeldFormIdsForThreads,
  suppressDetachedCancelDelivery,
  type DetachableToolCall,
} from "./pending-interactions-detach.fork.js";
import { heldToolCallTurnId } from "./pending-interactions-halt.fork.js";
import {
  lateAnswerOrConflict,
  recoverLateAnswer,
  type UnclaimedPluginAnswerDeliverer,
} from "./pending-interactions-late-answer.fork.js";
import { oldestPendingInteractionKind } from "./pending-interactions-notifications.fork.js";
import {
  isHostUnavailableReportCode,
  LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  startLiveHostCommand,
} from "../hosts/live-command.js";
import {
  pendingInteractionResolutionEquals,
  validatePendingInteractionResolution,
} from "./pending-interaction-validation.js";
import { emitPluginInteractionPending } from "../plugins/plugin-thread-events.js";
import { requestPendingInteractionParentNotice } from "./pending-interaction-parent-notice.js";
import { requireConnectedHostSession } from "../lib/entity-lookup.js";
import {
  SERVER_MOVE_FROZEN_RETRY_MS,
  isServerMoveFrozen,
} from "../server-move/freeze-state.js";

type RegisterPendingInteractionResult =
  | {
      outcome: "created" | "existing";
      interaction: PendingInteraction;
    }
  | {
      outcome: "rejected";
      reason: string;
    };

interface CreateInteractionArgs<TExisting> {
  thread: Thread;
  input:
    | CreatePendingInteractionInput
    | ((tx: DbTransaction) => CreatePendingInteractionInput);
  findExisting?: (tx: DbTransaction) => TExisting | null;
  onAnnounceFailed?: (interaction: PendingInteraction) => void;
}

interface CreatedInteraction {
  outcome: "created";
  interaction: PendingInteraction;
}

interface FoundInteraction<TExisting> {
  outcome: "existing";
  existing: TExisting;
}

interface RegisterPendingInteractionArgs {
  interaction: PendingInteractionCreate;
}

interface ResolvePendingInteractionArgs {
  answeredVia?: PluginAnswerOrigin;
  interactionId: string;
  resolution: PendingInteractionResolution;
  threadId: string;
}

interface QueueInteractionResolutionCommandArgs {
  interaction: PendingInteraction;
  resolution: PendingInteractionResolution;
}

interface CompleteResolvingInteractionArgs {
  interactionId: string;
  resolution: PendingInteractionResolution;
}

interface BuildInteractiveResolveCommandArgs {
  environmentId: string;
  interaction: PendingInteraction;
  resolution: PendingInteractionResolution;
}

export type PluginInteractionCancelReason =
  | "user"
  | "request-aborted"
  | "thread-stopped"
  | "thread-deleted"
  | "plugin-disposed"
  | "server-restarted"
  | "timeout";

export type PluginInteractionResult =
  | { outcome: "submitted"; value: JsonValue }
  | { outcome: "cancelled"; reason: PluginInteractionCancelReason };

type DescribePluginSubmission = NonNullable<
  PluginInteractionRequest["describeSubmission"]
>;

interface RequestPluginInteractionArgs {
  pluginId: string;
  threadId: string;
  rendererId: string;
  title: string;
  payload: JsonValue;
  presentation: ThreadEventItemPresentation;
  describeSubmission: DescribePluginSubmission | null;
  timeoutMs: number;
  signal?: AbortSignal;
  holdToolCall?: boolean;
  detachableToolCall?: DetachableToolCall;
  startDetached?: boolean;
  requireAppAnswer?: boolean;
  owner: PluginInteractionOwner;
}

interface RequestCoreInteractionArgs {
  threadId: string;
  turnId: string;
  payload: ApprovalPendingInteractionPayload;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type CoreInteractionResult =
  | { outcome: "resolved"; resolution: ApprovalPendingInteractionResolution }
  | { outcome: "interrupted" };

interface CoreInteractionWaiter {
  resolve: (result: CoreInteractionResult) => void;
  timer: ReturnType<typeof setTimeout>;
  removeAbortListener: () => void;
}

const MCP_TOOL_APPROVAL_INTERRUPTED = "MCP tool approval was interrupted.";
const MCP_TOOL_APPROVAL_SETUP_FAILED =
  "MCP tool approval could not be prepared.";

export interface PluginInteractionOwner {
  readonly pluginId: string;
}

interface PluginInteractionWaiter {
  detached: boolean;
  heldTurnId: string | null;
  threadId: string;
  toolCall: DetachableToolCall | null;
  owner: PluginInteractionOwner;
  resolve: (result: PluginInteractionResult) => void;
  timer: ReturnType<typeof setTimeout>;
  removeAbortListener: () => void;
  describeSubmission: DescribePluginSubmission | null;
  requireAppAnswer: boolean;
  submitting: boolean;
}

const DESCRIBE_SUBMISSION_TIMEOUT_MS = 2_000;

async function runDescribeSubmission(args: {
  describeSubmission: DescribePluginSubmission | null;
  value: JsonValue;
  interactionId: string;
  logger: ServerLogger;
}): Promise<PluginInteractionDescription | undefined> {
  if (args.describeSubmission === null) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const described = await Promise.race([
      Promise.resolve(args.describeSubmission(args.value)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("describeSubmission timed out")),
          DESCRIBE_SUBMISSION_TIMEOUT_MS,
        );
      }),
    ]);
    const parsed = pluginInteractionDescriptionSchema.safeParse(described);
    if (!parsed.success) {
      throw new Error(
        parsed.error.issues.map((issue) => issue.message).join("; "),
      );
    }
    return parsed.data;
  } catch (error) {
    args.logger.warn(
      { err: error, interactionId: args.interactionId },
      "Plugin interaction describeSubmission failed; row keeps its completed label",
    );
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

interface GetThreadInteractionArgs {
  interactionId: string;
  threadId: string;
}

interface InterruptPendingInteractionArgs {
  interactionId: string;
  reason: string;
}

type InteractiveResolveCommand = Extract<
  HostDaemonCommand,
  { type: "interactive.resolve" }
>;

type InteractiveResolveCommandResultReport = Extract<
  CommandResultReportForType<"interactive.resolve">,
  { type: "interactive.resolve" }
>;

interface SettleInteractiveResolveCommandResultArgs {
  command: InteractiveResolveCommand;
  deps: PendingInteractionTransactionDeps;
  report: InteractiveResolveCommandResultReport;
}

interface PendingInteractionTransactionDeps {
  db: DbTransaction;
  hub: DbNotifier;
}

interface BuildInteractionChangeMetadataArgs {
  db: AppDeps["db"] | DbTransaction;
  threadId: string;
}

interface InteractionChangeNotificationDeps {
  db: AppDeps["db"] | DbTransaction;
  hub: DbNotifier;
}

interface NotifyInteractionChangedArgs {
  deps: InteractionChangeNotificationDeps;
  threadId: string;
}

interface InterruptPendingInteractionsForThreadsLifecycleArgs {
  providerId: string;
  reason: string;
  threadIds: readonly string[];
}

interface InterruptWithdrawnProviderRequestArgs {
  providerId: string;
  providerRequestId: string;
  providerThreadId: string;
  reason: string;
  threadId: string;
}

interface InterruptPendingInteractionsForThreadIdsLifecycleArgs {
  reason: string;
  terminalHandoffs?: "include" | "only";
  sparingDetachedForms?: boolean;
  threadIds: readonly string[];
}

type CreateLifecycleDeps = LoggedWorkSessionDeps &
  Pick<
    AppDeps,
    "mcpAuthorization" | "mcpSessions" | "mcpTools" | "terminalSessions"
  >;

export function buildResolveConflictError(
  interaction: PendingInteraction,
): ApiError {
  return new ApiError(
    409,
    "invalid_request",
    `Pending interaction ${interaction.id} is already ${interaction.status}`,
  );
}

export interface PendingInteractionPluginDirectory {
  isLoaded(pluginId: string): boolean;
}

function getUnsupportedPendingInteractionReason(
  interaction: PendingInteractionCreate,
  plugins: PendingInteractionPluginDirectory | null,
): string | null {
  if (isPluginExtensionInteractionRequestPayload(interaction.payload)) {
    const { pluginId } = parseExtensionKind(interaction.payload.kind);
    if (plugins === null || !plugins.isLoaded(pluginId)) {
      return `Plugin "${pluginId}" is not loaded on this server, so the "${interaction.payload.kind}" request has no form to render`;
    }
    return null;
  }
  if (!isApprovalPendingInteractionPayload(interaction.payload)) {
    return null;
  }
  if (interaction.payload.availableDecisions.length === 0) {
    return "Approvals must include at least one available decision";
  }

  return null;
}

function buildInteractiveResolveCommand(
  args: BuildInteractiveResolveCommandArgs,
): Extract<HostDaemonCommand, { type: "interactive.resolve" }> {
  if (
    isPluginPendingInteraction(args.interaction) ||
    isCorePendingInteraction(args.interaction) ||
    isTerminalHandoffInteraction(args.interaction)
  ) {
    throw new Error("Only provider interactions produce host resolve commands");
  }
  return {
    type: "interactive.resolve",
    environmentId: args.environmentId,
    threadId: args.interaction.threadId,
    interactionId: args.interaction.id,
    providerId: args.interaction.providerId,
    providerThreadId: args.interaction.providerThreadId,
    providerRequestId: args.interaction.providerRequestId,
    resolution: args.resolution,
  };
}

type PendingInteractionLifecycleArgs = CreateLifecycleDeps;

export type ThreadInteractionSettledListener = (
  interaction: PendingInteraction,
) => void;

function buildInteractionChangeMetadata({
  db,
  threadId,
}: BuildInteractionChangeMetadataArgs): ThreadChangeMetadata | undefined {
  const thread = getThread(db, threadId);
  if (!thread) {
    return undefined;
  }
  return {
    hasPendingInteraction:
      getActivePendingInteractionForThread(db, threadId) !== null,
    pendingInteractionKind: oldestPendingInteractionKind(db, threadId),
    projectId: thread.projectId,
  };
}

export function notifyInteractionChanged({
  deps,
  threadId,
}: NotifyInteractionChangedArgs): void {
  deps.hub.notifyThread(
    threadId,
    ["interactions-changed"],
    buildInteractionChangeMetadata({
      db: deps.db,
      threadId,
    }),
  );
}

export class PendingInteractionLifecycle {
  private readonly deps: CreateLifecycleDeps;
  private readonly pluginWaiters = new Map<string, PluginInteractionWaiter>();
  private readonly coreWaiters = new Map<string, CoreInteractionWaiter>();
  private readonly answersAwaitingDaemon = new Set<string>();
  private readonly redeliveredAnswers = new Set<string>();
  private pluginDirectory: PendingInteractionPluginDirectory | null = null;
  private started = false;
  private interactionSettledListener: ThreadInteractionSettledListener | null =
    null;
  private unclaimedPluginAnswerDeliverer: UnclaimedPluginAnswerDeliverer | null =
    null;

  constructor(args: PendingInteractionLifecycleArgs) {
    this.deps = {
      coldStorage: args.coldStorage,
      config: args.config,
      db: args.db,
      hub: args.hub,
      lifecycleDedupers: args.lifecycleDedupers,
      logger: args.logger,
      machineAuth: args.machineAuth,
      mcpAuthorization: args.mcpAuthorization,
      mcpSessions: args.mcpSessions,
      mcpTools: args.mcpTools,
      providerRegistry: args.providerRegistry,
      pluginHostArtifacts: args.pluginHostArtifacts,
      aiServices: args.aiServices,
      skillTreeRegistry: args.skillTreeRegistry,
      telemetry: args.telemetry,
      terminalSessions: args.terminalSessions,
    };
  }

  setPluginDirectory(directory: PendingInteractionPluginDirectory): void {
    this.pluginDirectory = directory;
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.settleInterruptedRows(
      listActivePluginPendingInteractions(this.deps.db).flatMap((row) => {
        const updated = setPendingInteractionInterrupted(this.deps.db, {
          id: row.id,
          statusReason: "server-restarted",
        });
        return updated ? [updated] : [];
      }),
    );
    this.settleInterruptedRows(
      listActiveCorePendingInteractions(this.deps.db, "approval").flatMap(
        (row) => {
          const updated = setPendingInteractionInterrupted(this.deps.db, {
            id: row.id,
            statusReason: MCP_TOOL_APPROVAL_INTERRUPTED,
          });
          return updated ? [updated] : [];
        },
      ),
    );
    for (const row of listActiveCorePendingInteractions(
      this.deps.db,
      "launching_terminal_command",
    )) {
      const interaction = toPendingInteraction(row);
      if (
        !isTerminalHandoffInteraction(interaction) ||
        interaction.payload.launch.state !== "launching"
      ) {
        throw new Error("Invalid terminal handoff launch state");
      }
      const notifications = new NotificationBuffer();
      this.deps.db.transaction(
        (tx) => {
          const updated = updateTerminalHandoffPayload(tx, {
            id: row.id,
            previousPayload: row.payload,
            payload: JSON.stringify({
              ...interaction.payload,
              launch: { ...interaction.payload.launch, state: "uncertain" },
            }),
          });
          if (updated) {
            const reconciled = toPendingInteraction(updated);
            const deps = { db: tx, hub: notifications };
            appendPendingInteractionTimelineEventInTransaction(
              deps,
              reconciled,
            );
            notifyInteractionChanged({ deps, threadId: row.threadId });
          }
        },
        { behavior: "immediate" },
      );
      notifications.flushInto(this.deps.hub);
    }
  }

  shutdown(): void {
    this.settleInterruptedRows(
      [...this.coreWaiters.keys()].flatMap((id) => {
        const updated = setPendingInteractionInterrupted(this.deps.db, {
          id,
          statusReason: MCP_TOOL_APPROVAL_INTERRUPTED,
        });
        if (updated) return [updated];
        this.settleCoreWaiter(id, { outcome: "interrupted" });
        return [];
      }),
    );
  }

  setThreadInteractionSettledListener(
    listener: ThreadInteractionSettledListener,
  ): void {
    this.interactionSettledListener = listener;
  }

  setUnclaimedPluginAnswerDeliverer(
    deliverer: UnclaimedPluginAnswerDeliverer,
  ): void {
    this.unclaimedPluginAnswerDeliverer = deliverer;
  }

  listPendingThreadInteractions(threadId: string): PendingInteraction[] {
    return this.parseListRows(
      listPendingInteractionsByThread(this.deps.db, {
        threadId,
        statuses: ["pending", "resolving"],
      }),
    );
  }

  getThreadInteraction(args: GetThreadInteractionArgs): PendingInteraction {
    const interaction = this.requireInteraction(args.interactionId);
    if (interaction.threadId !== args.threadId) {
      throw new ApiError(
        404,
        "invalid_request",
        "Pending interaction not found",
      );
    }
    return interaction;
  }

  /**
   * Whether a pending interaction holds this thread's turn. A provider's
   * question or approval does: the provider is blocked on it, so nothing
   * else can be sent until it settles. A plugin's card has no turn and never
   * blocks a send; whatever answers it later steers or starts a turn.
   */
  hasTurnBoundPendingThreadInteraction(threadId: string): boolean {
    return hasTurnBoundActivePendingInteractionForThread(
      this.deps.db,
      threadId,
    );
  }

  registerPendingInteraction(
    args: RegisterPendingInteractionArgs,
  ): RegisterPendingInteractionResult {
    const { interaction } = args;
    const thread = getThread(this.deps.db, interaction.threadId);
    if (!thread || thread.deletedAt !== null) {
      return {
        outcome: "rejected",
        reason: "Thread does not exist",
      };
    }
    if (thread.providerId !== interaction.providerId) {
      return {
        outcome: "rejected",
        reason: `Thread ${interaction.threadId} belongs to provider ${thread.providerId}, not ${interaction.providerId}`,
      };
    }
    if (
      hasStoredTurnCompleted(this.deps.db, {
        threadId: interaction.threadId,
        turnId: interaction.turnId,
      })
    ) {
      return {
        outcome: "rejected",
        reason: `Turn ${interaction.turnId} already ended`,
      };
    }
    const unsupportedReason = getUnsupportedPendingInteractionReason(
      interaction,
      this.pluginDirectory,
    );
    if (unsupportedReason) {
      return {
        outcome: "rejected",
        reason: unsupportedReason,
      };
    }

    const payload = JSON.stringify(interaction.payload);
    const registered = this.createInteraction({
      thread,
      input: {
        threadId: interaction.threadId,
        turnId: interaction.turnId,
        originKind: "provider",
        providerId: interaction.providerId,
        providerThreadId: interaction.providerThreadId,
        providerRequestId: interaction.providerRequestId,
        payload,
        expiresAt: null,
      },
      findExisting: (tx): RegisterPendingInteractionResult | null => {
        const existing = getPendingInteractionByProviderRequest(tx, {
          providerId: interaction.providerId,
          providerThreadId: interaction.providerThreadId,
          providerRequestId: interaction.providerRequestId,
        });
        if (!existing) {
          return null;
        }
        if (existing.status !== "pending" && existing.status !== "resolving") {
          return {
            outcome: "rejected",
            reason: `Provider request ${interaction.providerRequestId} was already handled and cannot be reused`,
          };
        }
        if (existing.payload !== payload) {
          return {
            outcome: "rejected",
            reason: `Provider request ${interaction.providerRequestId} is already awaiting a different interaction payload`,
          };
        }
        return {
          outcome: "existing",
          interaction: toPendingInteraction(existing),
        };
      },
    });

    return registered.outcome === "existing"
      ? registered.existing
      : { outcome: "created", interaction: registered.interaction };
  }

  requestPluginInteraction(
    args: RequestPluginInteractionArgs,
  ): Promise<PluginInteractionResult> {
    const thread = getThread(this.deps.db, args.threadId);
    if (!thread || thread.deletedAt !== null) {
      throw new ApiError(404, "invalid_request", "Thread does not exist");
    }
    if (args.signal?.aborted) {
      return Promise.resolve({
        outcome: "cancelled",
        reason: "request-aborted",
      });
    }

    const { interaction } = this.createInteraction({
      thread,
      input: (tx) => ({
        originKind: "plugin",
        pluginId: args.pluginId,
        rendererId: args.rendererId,
        threadId: args.threadId,
        turnId: heldToolCallTurnId(tx, args),
        expiresAt: Date.now() + args.timeoutMs,
        payload: JSON.stringify({
          kind: "plugin",
          title: args.title,
          data: args.payload,
          presentation: args.presentation,
        }),
      }),
      onAnnounceFailed: (created) => {
        setPendingInteractionInterrupted(this.deps.db, {
          id: created.id,
          statusReason: "Plugin interaction setup failed",
        });
      },
    });
    return this.waitForPluginInteraction(interaction, args);
  }

  private waitForPluginInteraction(
    interaction: PendingInteraction,
    args: RequestPluginInteractionArgs,
  ): Promise<PluginInteractionResult> {
    return new Promise<PluginInteractionResult>((resolve) => {
      const abort = () => {
        this.cancelPluginInteractionFromCallback({
          interactionId: interaction.id,
          threadId: interaction.threadId,
          reason: "request-aborted",
        });
      };
      args.signal?.addEventListener("abort", abort, { once: true });
      const expire = () => {
        const waiter = this.pluginWaiters.get(interaction.id);
        if (waiter !== undefined && isServerMoveFrozen(this.deps.db)) {
          waiter.timer = setTimeout(expire, SERVER_MOVE_FROZEN_RETRY_MS);
          return;
        }
        this.cancelPluginInteractionFromCallback({
          interactionId: interaction.id,
          threadId: interaction.threadId,
          reason: "timeout",
        });
      };
      const timer = setTimeout(expire, args.timeoutMs);
      this.pluginWaiters.set(interaction.id, {
        detached: args.startDetached === true,
        heldTurnId: interaction.turnId,
        threadId: interaction.threadId,
        toolCall: args.detachableToolCall ?? null,
        owner: args.owner,
        resolve,
        timer,
        removeAbortListener: () =>
          args.signal?.removeEventListener("abort", abort),
        describeSubmission: args.describeSubmission,
        requireAppAnswer: args.requireAppAnswer === true,
        submitting: false,
      });
      if (args.signal?.aborted) {
        abort();
      }
      if (
        args.detachableToolCall !== undefined &&
        interaction.turnId !== null
      ) {
        args.detachableToolCall.armDetachOnAbort(() =>
          this.detachHeldPluginInteraction(interaction.id, null),
        );
      }
    });
  }

  private createInteraction(
    args: CreateInteractionArgs<never>,
  ): CreatedInteraction;
  private createInteraction<TExisting>(
    args: CreateInteractionArgs<TExisting> & {
      findExisting: (tx: DbTransaction) => TExisting | null;
    },
  ): CreatedInteraction | FoundInteraction<TExisting>;
  private createInteraction<TExisting>(
    args: CreateInteractionArgs<TExisting>,
  ): CreatedInteraction | FoundInteraction<TExisting> {
    const stored = this.deps.db.transaction((tx) => {
      const existing = args.findExisting?.(tx) ?? null;
      return existing === null
        ? {
            row: createPendingInteraction(
              tx,
              typeof args.input === "function" ? args.input(tx) : args.input,
            ),
            existing,
          }
        : { row: null, existing };
    });
    if (stored.row === null) {
      return { outcome: "existing", existing: stored.existing };
    }
    const interaction = toPendingInteraction(stored.row);
    try {
      this.announceCreatedInteraction(args.thread, interaction);
    } catch (error) {
      try {
        args.onAnnounceFailed?.(interaction);
      } catch (cleanupError) {
        this.deps.logger.warn(
          { err: cleanupError, interactionId: interaction.id },
          "Failed to clean up an interaction whose announcement failed",
        );
      }
      throw error;
    }
    return { outcome: "created", interaction };
  }

  private announceCreatedInteraction(
    thread: Thread,
    interaction: PendingInteraction,
  ): void {
    appendPendingInteractionTimelineEvent(this.deps, interaction, "server");
    notifyInteractionChanged({
      deps: this.deps,
      threadId: interaction.threadId,
    });
    emitPluginInteractionPending(thread, interaction);
    requestPendingInteractionParentNotice(
      { ...this.deps, pendingInteractions: this },
      thread,
      interaction,
    );
  }

  requestCoreInteraction(
    args: RequestCoreInteractionArgs,
  ): Promise<CoreInteractionResult> {
    const thread = getThread(this.deps.db, args.threadId);
    if (!thread || thread.deletedAt !== null) {
      throw new ApiError(404, "invalid_request", "Thread does not exist");
    }
    if (
      !hasStoredTurnStarted(this.deps.db, {
        threadId: args.threadId,
        turnId: args.turnId,
      }) ||
      hasStoredTurnCompleted(this.deps.db, {
        threadId: args.threadId,
        turnId: args.turnId,
      })
    ) {
      return Promise.resolve({ outcome: "interrupted" });
    }
    if (args.signal?.aborted) {
      return Promise.resolve({ outcome: "interrupted" });
    }

    const row = this.deps.db.transaction((tx) =>
      createPendingInteraction(tx, {
        originKind: "core",
        threadId: args.threadId,
        turnId: args.turnId,
        expiresAt: Date.now() + args.timeoutMs,
        payload: JSON.stringify(args.payload),
      }),
    );
    const interaction = toPendingInteraction(row);
    const pending = new Promise<CoreInteractionResult>((resolve) => {
      const interrupt = () => {
        this.interruptCoreInteraction(interaction.id);
      };
      args.signal?.addEventListener("abort", interrupt, { once: true });
      const expire = () => {
        if (isServerMoveFrozen(this.deps.db)) {
          const waiter = this.coreWaiters.get(interaction.id);
          if (waiter)
            waiter.timer = setTimeout(expire, SERVER_MOVE_FROZEN_RETRY_MS);
          return;
        }
        interrupt();
      };
      const timer = setTimeout(expire, args.timeoutMs);
      this.coreWaiters.set(interaction.id, {
        resolve,
        timer,
        removeAbortListener: () =>
          args.signal?.removeEventListener("abort", interrupt),
      });
    });
    try {
      appendPendingInteractionTimelineEvent(this.deps, interaction, "server");
      notifyInteractionChanged({
        deps: this.deps,
        threadId: interaction.threadId,
      });
    } catch (error) {
      const updated = setPendingInteractionInterrupted(this.deps.db, {
        id: interaction.id,
        statusReason: MCP_TOOL_APPROVAL_SETUP_FAILED,
      });
      this.settleCoreWaiter(interaction.id, { outcome: "interrupted" });
      if (updated) {
        this.settleInteractionTerminalState(toPendingInteraction(updated));
      }
      throw error;
    }
    return pending;
  }

  async respondToInteraction(args: {
    interactionId: string;
    threadId: string;
    value: JsonValue;
    answeredVia: PluginAnswerOrigin;
  }): Promise<PendingInteraction> {
    const current = this.getThreadInteraction(args);
    if (isPluginExtensionPendingInteraction(current)) {
      return this.resolvePendingInteraction({
        interactionId: args.interactionId,
        threadId: args.threadId,
        resolution: { kind: "request_answer", value: args.value },
        answeredVia: args.answeredVia,
      });
    }
    return this.respondToPluginInteraction(args);
  }

  async respondToPluginInteraction(args: {
    interactionId: string;
    threadId: string;
    value: JsonValue;
    answeredVia: PluginAnswerOrigin;
  }): Promise<PendingInteraction> {
    const current = this.getThreadInteraction(args);
    if (!isPluginPendingInteraction(current)) {
      throw new ApiError(400, "invalid_request", "Plugin interaction expected");
    }
    if (current.status !== "pending") {
      return recoverLateAnswer(this.lateAnswerHost(), current, args.value);
    }
    const waiter = this.pluginWaiters.get(current.id);
    if (waiter === undefined) {
      const interrupted = this.cancelPluginInteraction({
        interactionId: current.id,
        threadId: current.threadId,
        reason: "request-aborted",
      });
      throw buildResolveConflictError(interrupted);
    }
    assertPluginAnswerOriginAllowed(this.deps, {
      interaction: current,
      requireAppAnswer: waiter.requireAppAnswer,
      answeredVia: args.answeredVia,
    });
    if (waiter.submitting) {
      throw new ApiError(
        409,
        "invalid_request",
        "Pending interaction is already being submitted",
      );
    }
    waiter.submitting = true;
    const description = await runDescribeSubmission({
      describeSubmission: waiter.describeSubmission,
      value: args.value,
      interactionId: current.id,
      logger: this.deps.logger,
    });
    if (this.pluginWaiters.get(current.id) !== waiter) {
      return lateAnswerOrConflict(
        this.lateAnswerHost(),
        this.requireInteraction(current.id),
        args.value,
      );
    }
    const updated = setPendingInteractionResolved(this.deps.db, {
      id: current.id,
      resolution: JSON.stringify({
        kind: "plugin_submitted",
        answeredVia: args.answeredVia,
        ...(waiter.heldTurnId === null
          ? {}
          : { heldTurnId: waiter.heldTurnId }),
        ...(description === undefined ? {} : { description }),
      }),
    });
    if (!updated)
      throw buildResolveConflictError(this.requireInteraction(current.id));
    const interaction = toPendingInteraction(updated);
    this.settlePluginWaiter(interaction.id, {
      outcome: "submitted",
      value: args.value,
    });
    this.settlePluginInteractionTerminalSideEffects(interaction);
    return interaction;
  }

  cancelPluginInteraction(args: {
    interactionId: string;
    threadId: string;
    reason: PluginInteractionCancelReason;
  }): PendingInteraction {
    const current = this.getThreadInteraction(args);
    if (!isPluginPendingInteraction(current)) {
      throw new ApiError(
        400,
        "invalid_request",
        isPluginExtensionPendingInteraction(current)
          ? "A provider's request cannot be cancelled; stop the turn instead"
          : "Plugin interaction expected",
      );
    }
    if (current.status !== "pending" && current.status !== "resolving") {
      throw buildResolveConflictError(current);
    }
    const updated = setPendingInteractionInterrupted(this.deps.db, {
      id: current.id,
      statusReason: args.reason,
    });
    if (!updated)
      throw buildResolveConflictError(this.requireInteraction(current.id));
    const interaction = toPendingInteraction(updated);
    this.settlePluginWaiter(interaction.id, {
      outcome: "cancelled",
      reason: args.reason,
    });
    this.settlePluginInteractionTerminalSideEffects(interaction);
    return interaction;
  }

  interruptPluginInteractions(pluginId: string): PendingInteraction[] {
    return this.settleInterruptedRows(
      interruptPendingInteractionsForPlugin(this.deps.db, {
        pluginId,
        statusReason: "plugin-disposed",
      }),
    );
  }

  interruptOwnedPluginInteractions(
    owner: PluginInteractionOwner,
  ): PendingInteraction[] {
    const ids = [...this.pluginWaiters]
      .filter(([, waiter]) => waiter.owner === owner)
      .map(([id]) => id);
    return this.settleInterruptedRows(
      ids.flatMap((id) => {
        const updated = setPendingInteractionInterrupted(this.deps.db, {
          id,
          statusReason: "plugin-disposed",
        });
        if (updated) return [updated];
        this.settlePluginWaiter(id, {
          outcome: "cancelled",
          reason: "plugin-disposed",
        });
        return [];
      }),
    );
  }

  resolvePendingInteraction(
    args: ResolvePendingInteractionArgs,
  ): PendingInteraction {
    const currentRow = this.requireInteractionRow(args.interactionId);
    const current = toPendingInteraction(currentRow);
    if (current.threadId !== args.threadId) {
      throw new ApiError(
        404,
        "invalid_request",
        "Pending interaction not found",
      );
    }
    if (isTerminalHandoffInteraction(current)) {
      throw new ApiError(
        403,
        "invalid_request",
        "Only the user can report the command outcome.",
      );
    }
    if (current.status !== "pending") {
      if (
        (current.status === "resolving" || current.status === "resolved") &&
        pendingInteractionResolutionEquals(current.resolution, args.resolution)
      ) {
        return current;
      }

      throw buildResolveConflictError(current);
    }
    validatePendingInteractionResolution(current, args.resolution);
    const resolution = {
      ...args.resolution,
      answeredVia: args.answeredVia ?? "api",
    };

    if (
      isCorePendingInteraction(current) &&
      isApprovalPendingInteractionResolution(resolution)
    ) {
      const updated = setPendingInteractionResolved(this.deps.db, {
        id: current.id,
        resolution: JSON.stringify(resolution),
      });
      if (!updated)
        throw buildResolveConflictError(this.requireInteraction(current.id));
      const interaction = toPendingInteraction(updated);
      this.settleCoreWaiter(interaction.id, {
        outcome: "resolved",
        resolution,
      });
      this.settleInteractionTerminalState(interaction);
      return interaction;
    }

    const updated = this.queueInteractionResolutionCommand({
      interaction: current,
      resolution,
    });
    if (!updated) {
      const latest = this.getThreadInteraction({
        threadId: args.threadId,
        interactionId: args.interactionId,
      });
      if (
        (latest.status === "resolving" || latest.status === "resolved") &&
        pendingInteractionResolutionEquals(latest.resolution, args.resolution)
      ) {
        return latest;
      }

      throw buildResolveConflictError(latest);
    }

    const interaction = toPendingInteraction(updated);
    this.settleInteractionTerminalState(interaction);
    return interaction;
  }

  completeResolvingInteractionInTransaction(
    deps: PendingInteractionTransactionDeps,
    args: CompleteResolvingInteractionArgs,
  ): PendingInteraction | null {
    const updated = setPendingInteractionResolved(deps.db, {
      id: args.interactionId,
      resolution: JSON.stringify(args.resolution),
    });
    if (!updated) {
      return null;
    }

    const interaction = toPendingInteraction(updated);
    this.settleInteractionTerminalStateInTransaction(deps, interaction);
    return interaction;
  }

  interruptPendingInteractionInTransaction(
    deps: PendingInteractionTransactionDeps,
    args: InterruptPendingInteractionArgs,
  ): PendingInteraction | null {
    const updated = setPendingInteractionInterrupted(deps.db, {
      id: args.interactionId,
      statusReason: args.reason,
    });
    if (!updated) {
      return null;
    }

    const interaction = toPendingInteraction(updated);
    this.settleInteractionTerminalStateInTransaction(deps, interaction);
    return interaction;
  }

  settleInteractiveResolveCommandResultInTransaction(
    args: SettleInteractiveResolveCommandResultArgs,
  ): void {
    if (!args.report.ok) {
      if (isHostUnavailableReportCode(args.report.errorCode)) {
        this.answersAwaitingDaemon.add(args.command.interactionId);
        return;
      }
      if (
        args.report.errorCode === "stale_interactive_request" &&
        this.redeliveredAnswers.delete(args.command.interactionId)
      ) {
        this.completeResolvingInteractionInTransaction(args.deps, {
          interactionId: args.command.interactionId,
          resolution: args.command.resolution,
        });
        return;
      }
      this.interruptPendingInteractionInTransaction(args.deps, {
        interactionId: args.command.interactionId,
        reason: args.report.errorMessage,
      });
      return;
    }

    this.redeliveredAnswers.delete(args.command.interactionId);
    const completed = this.completeResolvingInteractionInTransaction(
      args.deps,
      {
        interactionId: args.command.interactionId,
        resolution: args.command.resolution,
      },
    );
    if (!completed) {
      this.deps.logger.info(
        {
          executionId: args.report.executionId,
          interactionId: args.command.interactionId,
        },
        "Interactive resolve command result did not advance pending interaction",
      );
    }
  }

  interruptPendingInteractionsForThreads(
    args: InterruptPendingInteractionsForThreadsLifecycleArgs,
  ): PendingInteraction[] {
    return this.settleInterruptedRows(
      interruptPendingInteractionsForThreads(this.deps.db, {
        providerId: args.providerId,
        threadIds: args.threadIds,
        statusReason: args.reason,
      }),
    );
  }

  interruptWithdrawnProviderRequest(
    args: InterruptWithdrawnProviderRequestArgs,
  ): PendingInteraction | null {
    const row = getPendingInteractionByProviderRequest(this.deps.db, args);
    if (!row || row.threadId !== args.threadId) {
      return null;
    }
    const updated = setPendingInteractionInterrupted(this.deps.db, {
      id: row.id,
      statusReason: args.reason,
    });
    if (!updated) {
      return null;
    }
    const interaction = toPendingInteraction(updated);
    appendPendingInteractionTimelineEvent(this.deps, interaction, "provider");
    notifyInteractionChanged({
      deps: this.deps,
      threadId: interaction.threadId,
    });
    this.notifyInteractionSettled(interaction);
    return interaction;
  }

  interruptPendingInteractionsForThreadIds(
    args: InterruptPendingInteractionsForThreadIdsLifecycleArgs,
  ): PendingInteraction[] {
    return this.settleInterruptedRows(
      interruptPendingInteractionsForThreadIds(this.deps.db, {
        excludedIds: this.excludedDetachedFormIds(args, null),
        terminalHandoffs: args.terminalHandoffs ?? "preserve",
        threadIds: args.threadIds,
        statusReason: args.reason,
      }),
    );
  }

  interruptPendingInteractionsForThreadIdsInTransaction(
    deps: PendingInteractionTransactionDeps,
    args: InterruptPendingInteractionsForThreadIdsLifecycleArgs,
  ): PendingInteraction[] {
    return this.settleInterruptedRowsInTransaction(
      deps,
      interruptPendingInteractionsForThreadIds(deps.db, {
        excludedIds: this.excludedDetachedFormIds(args, deps),
        terminalHandoffs: args.terminalHandoffs ?? "preserve",
        threadIds: args.threadIds,
        statusReason: args.reason,
      }),
    );
  }

  closeOptedInPluginForms(args: {
    reason: string;
    threadIds: readonly string[];
  }): PendingInteraction[] {
    const ids = optedInFormIdsForThreads(this.pluginWaiters, args.threadIds);
    return this.settleInterruptedRows(
      ids.flatMap((id) => {
        const updated = setPendingInteractionInterrupted(this.deps.db, {
          id,
          statusReason: args.reason,
        });
        return updated ? [updated] : [];
      }),
    );
  }

  private detachHeldPluginInteraction(
    interactionId: string,
    tx: PendingInteractionTransactionDeps | null,
  ): boolean {
    const waiter = this.pluginWaiters.get(interactionId);
    if (waiter === undefined) return false;
    if (waiter.detached) return true;
    const interaction =
      tx === null
        ? detachInteractionFromTurn(this.deps, interactionId)
        : detachInteractionRowInTransaction(tx, interactionId);
    if (interaction === null) return false;
    waiter.detached = true;
    notifyInteractionChanged({
      deps: tx ?? this.deps,
      threadId: interaction.threadId,
    });
    this.deps.logger.info(
      {
        threadId: interaction.threadId,
        interactionId: interaction.id,
        heldTurnId: waiter.heldTurnId,
      },
      "Detached a held plugin interaction from its turn",
    );
    return true;
  }

  private excludedDetachedFormIds(
    args: InterruptPendingInteractionsForThreadIdsLifecycleArgs,
    tx: PendingInteractionTransactionDeps | null,
  ): string[] {
    if (args.sparingDetachedForms !== true) return [];
    for (const id of optedInHeldFormIdsForThreads(
      this.pluginWaiters,
      args.threadIds,
    )) {
      if (this.detachHeldPluginInteraction(id, tx)) {
        this.pluginWaiters.get(id)?.toolCall?.detachFormCall();
      }
    }
    return detachedFormIdsForThreads(this.pluginWaiters, args.threadIds);
  }

  private settleInterruptedRows(
    rows: PendingInteractionRow[],
  ): PendingInteraction[] {
    const interactions = rows.map(toPendingInteraction);
    for (const interaction of interactions) {
      this.settleInterruptedPluginWaiter(interaction);
      this.settleInterruptedCoreWaiter(interaction);
    }
    for (const interaction of interactions) {
      this.settleInteractionTerminalState(interaction);
    }
    return interactions;
  }

  private settleInterruptedRowsInTransaction(
    deps: PendingInteractionTransactionDeps,
    rows: PendingInteractionRow[],
  ): PendingInteraction[] {
    const interactions = rows.map(toPendingInteraction);
    for (const interaction of interactions) {
      this.settleInteractionTerminalStateInTransaction(deps, interaction);
    }
    for (const interaction of interactions) {
      this.settleInterruptedPluginWaiterAfterTransaction(interaction);
      this.settleInterruptedCoreWaiterAfterTransaction(interaction);
    }
    return interactions;
  }

  private queueInteractionResolutionCommand(
    args: QueueInteractionResolutionCommandArgs,
  ): PendingInteractionRow | null {
    const thread = getThread(this.deps.db, args.interaction.threadId);
    if (!thread?.environmentId) {
      throwThreadEnvironmentUnavailable(
        threadEnvironmentUnavailableDetails("never_attached", null),
      );
    }

    const environment = getEnvironment(this.deps.db, thread.environmentId);
    if (!environment) {
      throwThreadEnvironmentUnavailable(
        threadEnvironmentUnavailableDetails("destroyed", null),
      );
    }
    requireConnectedHostSession(this.deps, environment.hostId);

    const command = buildInteractiveResolveCommand({
      environmentId: environment.id,
      interaction: args.interaction,
      resolution: args.resolution,
    });
    const resolutionJson = JSON.stringify(args.resolution);
    const updated = this.deps.db.transaction((tx) =>
      setPendingInteractionResolving(tx, {
        id: args.interaction.id,
        resolution: resolutionJson,
      }),
    );

    if (updated) {
      this.startInteractiveResolveCommand(command, environment.hostId);
    }

    return updated;
  }

  private startInteractiveResolveCommand(
    command: ReturnType<typeof buildInteractiveResolveCommand>,
    hostId: string,
  ): void {
    startLiveHostCommand(
      { ...this.deps, pendingInteractions: this },
      {
        command,
        hostId,
        timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
        onError: ({ error }) => {
          this.deps.logger.warn(
            { err: error, interactionId: command.interactionId },
            "Live interactive resolve command failed",
          );
        },
      },
    );
  }

  completeResolvingInteractionWithoutAck(interactionId: string): void {
    const row = getPendingInteraction(this.deps.db, interactionId);
    if (row === null || row.status !== "resolving") return;
    const interaction = toPendingInteraction(row);
    if (
      isTerminalHandoffInteraction(interaction) ||
      interaction.resolution === null
    )
      return;
    const resolution = interaction.resolution;
    const notifications = new NotificationBuffer();
    this.deps.db.transaction(
      (tx) =>
        this.completeResolvingInteractionInTransaction(
          { db: tx, hub: notifications },
          { interactionId, resolution },
        ),
      { behavior: "immediate" },
    );
    notifications.flushInto(this.deps.hub);
  }

  redeliverAnswersAwaitingDaemon(hostId: string): void {
    for (const interactionId of this.answersAwaitingDaemon) {
      const row = getPendingInteraction(this.deps.db, interactionId);
      if (row === null || row.status !== "resolving") {
        this.answersAwaitingDaemon.delete(interactionId);
        continue;
      }
      if (this.interactionEnvironment(row)?.hostId !== hostId) continue;
      this.answersAwaitingDaemon.delete(interactionId);
      this.redeliverResolvingInteraction(interactionId);
    }
  }

  redeliverResolvingInteraction(interactionId: string): void {
    const row = getPendingInteraction(this.deps.db, interactionId);
    if (row === null || row.status !== "resolving") return;
    const interaction = toPendingInteraction(row);
    const environment = this.interactionEnvironment(row);
    if (
      isTerminalHandoffInteraction(interaction) ||
      environment === null ||
      interaction.resolution === null
    )
      return;
    this.redeliveredAnswers.add(interactionId);
    this.startInteractiveResolveCommand(
      buildInteractiveResolveCommand({
        environmentId: environment.id,
        interaction,
        resolution: interaction.resolution,
      }),
      environment.hostId,
    );
  }

  private interactionEnvironment(row: PendingInteractionRow) {
    const environmentId =
      getThread(this.deps.db, row.threadId)?.environmentId ?? null;
    return environmentId === null
      ? null
      : getEnvironment(this.deps.db, environmentId);
  }

  private requireInteraction(interactionId: string): PendingInteraction {
    return toPendingInteraction(this.requireInteractionRow(interactionId));
  }

  private parseListRows(rows: PendingInteractionRow[]): PendingInteraction[] {
    const interactions: PendingInteraction[] = [];
    for (const row of rows) {
      try {
        interactions.push(toPendingInteraction(row));
      } catch (error) {
        if (error instanceof PendingInteractionSerializationError) {
          this.deps.logger.warn(
            {
              field: error.field,
              interactionId: error.interactionId,
              ...productionErrorLogFields(error),
            },
            "Skipping corrupt pending interaction row",
          );
          continue;
        }
        throw error;
      }
    }
    return interactions;
  }

  private requireInteractionRow(interactionId: string): PendingInteractionRow {
    const interaction = getPendingInteraction(this.deps.db, interactionId);
    if (!interaction) {
      throw new ApiError(
        404,
        "invalid_request",
        "Pending interaction not found",
      );
    }

    return interaction;
  }

  private endProviderWaitForInterruptedInteraction(
    interaction: PendingInteraction,
  ): void {
    if (interaction.status !== "interrupted") return;
    const row = getPendingInteraction(this.deps.db, interaction.id);
    if (
      row === null ||
      row.status !== "interrupted" ||
      row.originKind !== "provider" ||
      row.providerId === null ||
      row.providerThreadId === null ||
      row.providerRequestId === null
    ) {
      return;
    }
    const environment = this.interactionEnvironment(row);
    if (environment === null) return;
    this.deps.hub.sendDaemonMessage(environment.hostId, {
      type: "interactive-requests.end",
      requests: [
        {
          threadId: row.threadId,
          providerId: row.providerId,
          providerThreadId: row.providerThreadId,
          providerRequestId: row.providerRequestId,
        },
      ],
      reason: row.statusReason ?? "The question was closed",
    });
  }

  private settleInteractionTerminalState(
    interaction: PendingInteraction,
  ): void {
    this.endProviderWaitForInterruptedInteraction(interaction);
    appendPendingInteractionTimelineEvent(this.deps, interaction, "server");
    notifyInteractionChanged({
      deps: this.deps,
      threadId: interaction.threadId,
    });
    this.notifyInteractionSettled(interaction);
  }

  private settleInteractionTerminalStateInTransaction(
    deps: PendingInteractionTransactionDeps,
    interaction: PendingInteraction,
  ): void {
    if (interaction.status === "interrupted") {
      queueMicrotask(() =>
        this.endProviderWaitForInterruptedInteraction(interaction),
      );
    }
    appendPendingInteractionTimelineEventInTransaction(deps, interaction);
    notifyInteractionChanged({
      deps,
      threadId: interaction.threadId,
    });
    this.notifyInteractionSettled(interaction);
  }

  private notifyInteractionSettled(interaction: PendingInteraction): void {
    if (!this.interactionSettledListener) {
      return;
    }
    try {
      this.interactionSettledListener(interaction);
    } catch (error) {
      this.deps.logger.warn(
        { err: error, threadId: interaction.threadId },
        "Pending interaction settled listener failed",
      );
    }
  }

  private lateAnswerHost() {
    return {
      deliverer: this.unclaimedPluginAnswerDeliverer,
      logger: this.deps.logger,
      requireInteraction: (interactionId: string) =>
        this.requireInteraction(interactionId),
      settle: (interaction: PendingInteraction) =>
        this.settlePluginInteractionTerminalSideEffects(interaction),
    };
  }

  private cancelPluginInteractionFromCallback(args: {
    interactionId: string;
    threadId: string;
    reason: PluginInteractionCancelReason;
  }): void {
    try {
      this.cancelPluginInteraction(args);
    } catch (error) {
      this.settlePluginWaiter(args.interactionId, {
        outcome: "cancelled",
        reason: args.reason,
      });
      this.deps.logger.warn(
        {
          err: error,
          interactionId: args.interactionId,
          reason: args.reason,
        },
        "Failed to cancel plugin interaction from callback",
      );
    }
  }

  private settlePluginInteractionTerminalSideEffects(
    interaction: PendingInteraction,
  ): void {
    try {
      this.settleInteractionTerminalState(interaction);
    } catch (error) {
      this.deps.logger.warn(
        { err: error, interactionId: interaction.id },
        "Failed to publish plugin interaction terminal state",
      );
    }
  }

  private settleInterruptedPluginWaiterAfterTransaction(
    interaction: PendingInteraction,
  ): void {
    queueMicrotask(() => {
      try {
        const row = getPendingInteraction(this.deps.db, interaction.id);
        if (!row) {
          this.settleInterruptedPluginWaiter(interaction);
          return;
        }
        const current = toPendingInteraction(row);
        if (current.status === "interrupted") {
          this.settleInterruptedPluginWaiter(current);
        }
      } catch (error) {
        this.deps.logger.warn(
          { err: error, interactionId: interaction.id },
          "Failed to settle plugin interaction after transaction",
        );
      }
    });
  }

  private settleInterruptedPluginWaiter(interaction: PendingInteraction): void {
    if (
      isPluginPendingInteraction(interaction) &&
      interaction.status === "interrupted"
    ) {
      this.settlePluginWaiter(interaction.id, {
        outcome: "cancelled",
        reason: this.normalizePluginCancelReason(interaction.statusReason),
      });
    }
  }

  private settleInterruptedCoreWaiterAfterTransaction(
    interaction: PendingInteraction,
  ): void {
    queueMicrotask(() => {
      try {
        const row = getPendingInteraction(this.deps.db, interaction.id);
        if (!row) {
          this.settleInterruptedCoreWaiter(interaction);
          return;
        }
        const current = toPendingInteraction(row);
        if (current.status === "interrupted") {
          this.settleInterruptedCoreWaiter(current);
        }
      } catch (error) {
        this.deps.logger.warn(
          { err: error, interactionId: interaction.id },
          "Failed to settle core interaction after transaction",
        );
      }
    });
  }

  private settlePluginWaiter(
    interactionId: string,
    result: PluginInteractionResult,
  ): void {
    const waiter = this.pluginWaiters.get(interactionId);
    if (!waiter) return;
    suppressDetachedCancelDelivery(waiter, { interactionId, result });
    this.pluginWaiters.delete(interactionId);
    clearTimeout(waiter.timer);
    waiter.removeAbortListener();
    waiter.resolve(result);
  }

  private interruptCoreInteraction(interactionId: string): void {
    const updated = setPendingInteractionInterrupted(this.deps.db, {
      id: interactionId,
      statusReason: MCP_TOOL_APPROVAL_INTERRUPTED,
    });
    if (!updated) return;
    const interaction = toPendingInteraction(updated);
    this.settleCoreWaiter(interaction.id, { outcome: "interrupted" });
    this.settleInteractionTerminalState(interaction);
  }

  private settleInterruptedCoreWaiter(interaction: PendingInteraction): void {
    if (
      isCorePendingInteraction(interaction) &&
      interaction.status === "interrupted"
    ) {
      this.settleCoreWaiter(interaction.id, { outcome: "interrupted" });
    }
  }

  private settleCoreWaiter(
    interactionId: string,
    result: CoreInteractionResult,
  ): void {
    const waiter = this.coreWaiters.get(interactionId);
    if (!waiter) return;
    this.coreWaiters.delete(interactionId);
    clearTimeout(waiter.timer);
    waiter.removeAbortListener();
    waiter.resolve(result);
  }

  private normalizePluginCancelReason(
    reason: string | null,
  ): PluginInteractionCancelReason {
    switch (reason) {
      case "user":
      case "request-aborted":
      case "thread-stopped":
      case "thread-deleted":
      case "plugin-disposed":
      case "server-restarted":
      case "timeout":
        return reason;
      default:
        return "thread-stopped";
    }
  }
}
