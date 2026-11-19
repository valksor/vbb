import { runColdStorageMoveSweep } from "../threads/cold-storage-moves.fork.js";
import { runProviderTurnWatchdogSweep } from "../threads/provider-turn-watchdog.js";
import { reconcileBranchPromotions } from "../threads/thread-environment-branch.fork.js";
import { defineSingleItemSweep } from "./item-sweep.js";
import {
  runIncrementalVacuumAboveFreelistThreshold,
  type PeriodicSweepJob,
} from "./periodic-sweeps.js";

export const FORK_PERIODIC_SWEEP_JOBS: PeriodicSweepJob[] = [
  {
    cadenceMs: 60_000,
    category: "orphan-cleanup",
    name: "cold-archive-file-reclamation",
    background: false,
    sweep: (deps) =>
      defineSingleItemSweep({
        name: "cold-archive-file-reclamation",
        process: () => {
          deps.coldStorage.reclaimObsoleteFiles();
        },
      }),
  },
  {
    cadenceMs: 60_000,
    category: "retention",
    name: "cold-storage-moves",
    background: true,
    sweep: (deps, now) =>
      defineSingleItemSweep({
        name: "cold-storage-moves",
        process: async () => {
          const result = await runColdStorageMoveSweep(
            {
              ...deps,
              reclaim: () =>
                runIncrementalVacuumAboveFreelistThreshold(deps.db.$client, {
                  logFields: {},
                  logger: deps.logger,
                  walCheckpointer: deps.walCheckpointer,
                }),
            },
            now,
          );
          if (result.moved + result.failed > 0) {
            deps.logger.info({ result }, "Cold storage move run finished");
          }
        },
      }),
  },
  {
    cadenceMs: 15_000,
    category: "durable-intent-retry",
    name: "branch-promotion-reconciliation",
    background: false,
    sweep: (deps) =>
      defineSingleItemSweep({
        name: "branch-promotion-reconciliation",
        process: () => reconcileBranchPromotions(deps),
      }),
  },
  {
    cadenceMs: 60_000,
    category: "maintenance",
    name: "provider-turn-idle-watchdog",
    background: false,
    sweep: (deps, now) =>
      defineSingleItemSweep({
        name: "provider-turn-idle-watchdog",
        process: async () => {
          await runProviderTurnWatchdogSweep(deps, { now });
        },
      }),
  },
];
