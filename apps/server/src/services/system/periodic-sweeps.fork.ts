import { runProviderTurnWatchdogSweep } from "../threads/provider-turn-watchdog.js";
import { reconcileBranchPromotions } from "../threads/thread-environment-branch.fork.js";
import { defineSingleItemSweep } from "./item-sweep.js";
import type { PeriodicSweepJob } from "./periodic-sweeps.js";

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
        process: () => {
          runProviderTurnWatchdogSweep(deps, { now });
        },
      }),
  },
];
