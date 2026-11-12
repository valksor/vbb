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
}

function createBoundedRunner(limit: number): BoundedRunner {
  const pending: (() => Promise<void>)[] = [];
  let running = 0;
  function drain(): void {
    while (running < limit && pending.length > 0) {
      const run = pending.shift();
      if (run === undefined) return;
      running += 1;
      void run().finally(() => {
        running -= 1;
        drain();
      });
    }
  }
  return {
    enqueue(run) {
      pending.push(run);
      drain();
    },
  };
}

export interface LifecycleDedupers {
  providerModelCatalogs: ProviderModelCatalogStore;
  queuedMessageDispatch: AsyncRerunner<string>;
  threadProvisionAdvance: AsyncRerunner<string>;
  threadStorageDeletions: BoundedRunner;
}

export function createLifecycleDedupers(): LifecycleDedupers {
  const threadProvisionAdvance = createAsyncRerunner<string>();
  return {
    providerModelCatalogs: createProviderModelCatalogStore({
      now: Date.now,
      pushCoalesceMs: PROVIDER_MODEL_CATALOG_PUSH_COALESCE_MS,
      memoryEntryLimit: PROVIDER_MODEL_CATALOG_MEMORY_ENTRY_LIMIT,
    }),
    queuedMessageDispatch: createAsyncRerunner<string>(),
    threadProvisionAdvance,
    threadStorageDeletions: createBoundedRunner(
      THREAD_STORAGE_DELETION_CONCURRENCY,
    ),
  };
}
