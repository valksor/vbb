import {
  detachPendingPluginInteractionFromTurn,
  type DbConnection,
  type DbNotifier,
  type DbTransaction,
} from "@bb/db";
import type { PendingInteraction } from "@bb/domain";
import { NotificationBuffer } from "../lib/notification-buffer.js";
import { appendPendingInteractionTimelineEventInTransaction } from "./pending-interaction-timeline.js";
import { toPendingInteraction } from "./pending-interaction-serialization.js";

export interface DetachableToolCall {
  armDetachOnAbort(detach: () => boolean): void;
  detachFormCall(): boolean;
  isFormDetached(): boolean;
  suppressDetachedDelivery(suppression: {
    interactionId: string;
    reason: string;
  }): void;
}

export interface DetachableWaiterState {
  detached: boolean;
  heldTurnId: string | null;
  threadId: string;
  toolCall: DetachableToolCall | null;
}

export function detachInteractionRowInTransaction(
  deps: { db: DbTransaction; hub: DbNotifier },
  interactionId: string,
): PendingInteraction | null {
  const row = detachPendingPluginInteractionFromTurn(deps.db, {
    id: interactionId,
  });
  if (row === null) return null;
  const detached = toPendingInteraction(row);
  appendPendingInteractionTimelineEventInTransaction(deps, detached);
  return detached;
}

export function detachInteractionFromTurn(
  deps: { db: DbConnection; hub: DbNotifier },
  interactionId: string,
): PendingInteraction | null {
  const notifications = new NotificationBuffer();
  const interaction = deps.db.transaction(
    (tx) =>
      detachInteractionRowInTransaction(
        { db: tx, hub: notifications },
        interactionId,
      ),
    { behavior: "immediate" },
  );
  notifications.flushInto(deps.hub);
  return interaction;
}

export function detachedFormIdsForThreads(
  waiters: ReadonlyMap<string, DetachableWaiterState>,
  threadIds: readonly string[],
): string[] {
  const threads = new Set(threadIds);
  return [...waiters]
    .filter(([, waiter]) => waiter.detached && threads.has(waiter.threadId))
    .map(([id]) => id);
}

export function optedInHeldFormIdsForThreads(
  waiters: ReadonlyMap<string, DetachableWaiterState>,
  threadIds: readonly string[],
): string[] {
  const threads = new Set(threadIds);
  return [...waiters]
    .filter(
      ([, waiter]) =>
        waiter.toolCall !== null &&
        !waiter.detached &&
        waiter.heldTurnId !== null &&
        threads.has(waiter.threadId),
    )
    .map(([id]) => id);
}

export function optedInFormIdsForThreads(
  waiters: ReadonlyMap<string, DetachableWaiterState>,
  threadIds: readonly string[],
): string[] {
  const threads = new Set(threadIds);
  return [...waiters]
    .filter(
      ([, waiter]) => waiter.toolCall !== null && threads.has(waiter.threadId),
    )
    .map(([id]) => id);
}

export function suppressDetachedCancelDelivery(
  waiter: DetachableWaiterState,
  args: {
    interactionId: string;
    result: { outcome: "submitted" } | { outcome: "cancelled"; reason: string };
  },
): void {
  if (!waiter.detached || waiter.toolCall === null) return;
  if (args.result.outcome !== "cancelled") return;
  waiter.toolCall.suppressDetachedDelivery({
    interactionId: args.interactionId,
    reason: args.result.reason,
  });
}
