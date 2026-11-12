import type { AppDeps } from "../../types.js";
import { throwUnlessHistoryReady } from "./cold-storage.js";

export function requireThreadAppendReady(
  deps: Pick<AppDeps, "coldStorage">,
  threadId: string,
): void {
  throwUnlessHistoryReady(deps.coldStorage.requestForAppend(threadId));
}

export interface AppendReadinessPartition<TItem> {
  deferred: TItem[];
  ready: TItem[];
}

interface PartitionByReadinessArgs<TItem> {
  items: readonly TItem[];
  operation: string;
  threadIdOf: (item: TItem) => string;
}

function partitionByReadiness<TItem>(
  deps: Pick<AppDeps, "logger">,
  args: PartitionByReadinessArgs<TItem>,
  readinessOf: (threadId: string) => string,
): AppendReadinessPartition<TItem> {
  const stateByThreadId = new Map<string, string>();
  const ready: TItem[] = [];
  const deferred: TItem[] = [];
  for (const item of args.items) {
    const threadId = args.threadIdOf(item);
    if (!stateByThreadId.has(threadId)) {
      stateByThreadId.set(threadId, readinessOf(threadId));
    }
    (stateByThreadId.get(threadId) === "ready" ? ready : deferred).push(item);
  }
  const deferredThreads = [...stateByThreadId].flatMap(([threadId, state]) =>
    state === "ready" ? [] : [{ state, threadId }],
  );
  if (deferredThreads.length > 0) {
    deps.logger.info(
      { deferredThreads, operation: args.operation },
      "Skipped threads whose history is not hot; the next run retries them",
    );
  }
  return { deferred, ready };
}

export function partitionByAppendReadiness<TItem>(
  deps: Pick<AppDeps, "coldStorage" | "logger">,
  args: PartitionByReadinessArgs<TItem>,
): AppendReadinessPartition<TItem> {
  return partitionByReadiness(
    deps,
    args,
    (threadId) => deps.coldStorage.requestForAppend(threadId).state,
  );
}

export function partitionByInspectedReadiness<TItem>(
  deps: Pick<AppDeps, "coldStorage" | "logger">,
  args: PartitionByReadinessArgs<TItem>,
): AppendReadinessPartition<TItem> {
  return partitionByReadiness(
    deps,
    args,
    (threadId) => deps.coldStorage.inspect(threadId).state,
  );
}

export function requestAppendRestores(
  deps: Pick<AppDeps, "coldStorage">,
  threadIds: Iterable<string>,
): void {
  for (const threadId of new Set(threadIds)) {
    deps.coldStorage.requestForAppend(threadId);
  }
}
