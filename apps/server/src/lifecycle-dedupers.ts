import {
  createAsyncRerunner,
  type AsyncRerunner,
} from "./services/lib/async-deduper.js";
import {
  createProviderModelCatalogStore,
  PROVIDER_MODEL_CATALOG_MEMORY_ENTRY_LIMIT,
  PROVIDER_MODEL_CATALOG_PUSH_COALESCE_MS,
  type ProviderModelCatalogStore,
} from "./services/providers/provider-model-catalog-store.js";

export const THREAD_STORAGE_DELETION_CONCURRENCY = 4;

export interface BoundedRunner {
  enqueue(run: () => Promise<void>): void;
  settled(): Promise<void>;
}

function createBoundedRunner(limit: number): BoundedRunner {
  const pending: (() => Promise<void>)[] = [];
  const active = new Set<Promise<void>>();
  function drain(): void {
    while (active.size < limit && pending.length > 0) {
      const run = pending.shift();
      if (run === undefined) return;
      const started: Promise<void> = run().finally(() => {
        active.delete(started);
        drain();
      });
      active.add(started);
    }
  }
  return {
    enqueue(run) {
      pending.push(run);
      drain();
    },
    async settled() {
      while (active.size > 0 || pending.length > 0) {
        await Promise.allSettled([...active]);
      }
    },
  };
}

export interface LifecycleDedupers {
  providerModelCatalogs: ProviderModelCatalogStore;
  queuedMessageDispatch: AsyncRerunner<string>;
  threadProvisionAdvance: AsyncRerunner<string>;
  threadStorageDeletions: BoundedRunner;
  settled(timeoutMs: number): Promise<boolean>;
  track<T>(work: Promise<T>): Promise<T>;
}

export function createLifecycleDedupers(): LifecycleDedupers {
  const threadProvisionAdvance = createAsyncRerunner<string>();
  const queuedMessageDispatch = createAsyncRerunner<string>();
  const threadStorageDeletions = createBoundedRunner(
    THREAD_STORAGE_DELETION_CONCURRENCY,
  );
  const trackedWork = new Set<Promise<void>>();
  return {
    providerModelCatalogs: createProviderModelCatalogStore({
      now: Date.now,
      pushCoalesceMs: PROVIDER_MODEL_CATALOG_PUSH_COALESCE_MS,
      memoryEntryLimit: PROVIDER_MODEL_CATALOG_MEMORY_ENTRY_LIMIT,
    }),
    queuedMessageDispatch,
    threadProvisionAdvance,
    threadStorageDeletions,
    async settled(timeoutMs) {
      let timer: NodeJS.Timeout | undefined;
      let abandoned = false;
      const timedOut = new Promise<false>((resolve) => {
        timer = setTimeout(() => {
          abandoned = true;
          resolve(false);
        }, timeoutMs);
      });
      const drained = (async (): Promise<boolean> => {
        do {
          await Promise.all([...trackedWork]);
          if (abandoned) return false;
          await threadProvisionAdvance.settled();
          if (abandoned) return false;
          await queuedMessageDispatch.settled();
          if (abandoned) return false;
          await threadStorageDeletions.settled();
        } while (!abandoned && trackedWork.size > 0);
        return !abandoned;
      })();
      const outcome = await Promise.race([drained, timedOut]);
      clearTimeout(timer);
      return outcome;
    },
    track(work) {
      const tracked = work.then(
        () => undefined,
        () => undefined,
      );
      trackedWork.add(tracked);
      void tracked.then(() => trackedWork.delete(tracked));
      return work;
    },
  };
}
