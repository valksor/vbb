// oxlint-disable-next-line no-restricted-imports
import { existsSync } from "node:fs";
// oxlint-disable-next-line no-restricted-imports
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatLettlandSeedStatePath,
  LETTLAND_SEED_REPOSITORY_URL,
  parseLettlandSeedList,
  readLettlandSeedState,
  writeLettlandSeedState,
  type LettlandSeedList,
  type LettlandSeedState,
} from "@bb/config/lettland-seed";
import { getInstalledPlugin, type DbConnection } from "@bb/db";
import type { PluginSourceSelection } from "@bb/server-contract";
import type { ServerLogger } from "../../types.js";
import {
  createPluginInstallJobs,
  type PluginInstallJobs,
} from "./plugin-install-jobs.js";
import type { PluginService } from "./plugin-service.js";

export const LETTLAND_SEED_LIST_FILE_NAME = "lettland-seed.fork.json";
export const LETTLAND_TRANSIENT_FAILURE_LIMIT = 5;
export const LETTLAND_TRANSIENT_FAILURE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));

type SeedPlugins = Pick<PluginService, "install" | "list">;
type SeedLogger = Pick<ServerLogger, "error" | "info" | "warn">;

export interface LettlandSeedDeps {
  dataDir: string;
  db: DbConnection;
  installJobs?: PluginInstallJobs;
  list: LettlandSeedList;
  logger: SeedLogger;
  now?: () => number;
  plugins: SeedPlugins;
  repositoryUrl?: string;
  vbbVersion: string;
}

type InstallOutcome =
  | { kind: "installed" }
  | { kind: "transient"; reason: string }
  | { kind: "failed"; reason: string }
  | { kind: "cancelled" };

export function resolveLettlandSeedListPath(
  baseDirectory = moduleDirectory,
): string {
  const candidates = [
    path.resolve(baseDirectory, "../../../../../packages/bundled-plugins/dist"),
    path.resolve(baseDirectory, "builtin-plugins"),
    path.resolve(baseDirectory, "../../../../../plugins"),
  ];
  const directory =
    candidates.find((candidate) =>
      existsSync(path.join(candidate, LETTLAND_SEED_LIST_FILE_NAME)),
    ) ?? candidates[2];
  return path.join(directory, LETTLAND_SEED_LIST_FILE_NAME);
}

export async function loadLettlandSeedList(
  listPath = resolveLettlandSeedListPath(),
): Promise<LettlandSeedList> {
  try {
    return parseLettlandSeedList(await readFile(listPath, "utf8"));
  } catch (error) {
    throw new Error(
      `${listPath} is not a valid lettland seed list: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function displayPath(target: string): string {
  const home = homedir();
  return target.startsWith(`${home}${path.sep}`)
    ? `~${target.slice(home.length)}`
    : target;
}

function withoutKey<T>(record: Record<string, T>, key: string) {
  return Object.fromEntries(
    Object.entries(record).filter(([name]) => name !== key),
  );
}

export async function seedLettlandPlugins(
  deps: LettlandSeedDeps,
): Promise<void> {
  const { dataDir, db, list, logger, plugins, vbbVersion } = deps;
  const now = deps.now ?? Date.now;
  const repositoryUrl = deps.repositoryUrl ?? LETTLAND_SEED_REPOSITORY_URL;
  const installJobs =
    deps.installJobs ?? createPluginInstallJobs({ notifyChanged: () => {} });
  const statePath = formatLettlandSeedStatePath(dataDir);
  let state: LettlandSeedState;
  try {
    state = await readLettlandSeedState(dataDir);
  } catch (error) {
    logger.error(
      { err: error },
      `lettland plugin seeding skipped: ${error instanceof Error ? error.message : String(error)}; fix or delete ${displayPath(statePath)}`,
    );
    return;
  }

  const source = `git:${repositoryUrl}@${list.ref}`;
  const repositoryPrefix = `git:${repositoryUrl}@`;
  const isoNow = () => new Date(now()).toISOString();

  async function save(next: LettlandSeedState): Promise<void> {
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    await writeLettlandSeedState(dataDir, next);
    state = next;
  }

  function markInstalled(name: string, sha: string | null): LettlandSeedState {
    return {
      ...state,
      bumping: withoutKey(state.bumping, name),
      failed: withoutKey(state.failed, name),
      installed: { ...state.installed, [name]: { at: isoNow(), sha } },
      transientFailures: withoutKey(state.transientFailures, name),
    };
  }

  function markFailed(
    name: string,
    reason: string,
    keepInstalled: boolean,
  ): LettlandSeedState {
    return {
      ...state,
      failed: {
        ...state.failed,
        [name]: { at: isoNow(), reason, vbbVersion },
      },
      installed: keepInstalled
        ? state.installed
        : withoutKey(state.installed, name),
      transientFailures: withoutKey(state.transientFailures, name),
    };
  }

  function markTransient(
    name: string,
    reason: string,
    keepInstalled: boolean,
  ): LettlandSeedState {
    const previous = state.transientFailures[name];
    const count = (previous?.count ?? 0) + 1;
    const firstAt = previous?.firstAt ?? isoNow();
    const spansWindow =
      now() - Date.parse(firstAt) >= LETTLAND_TRANSIENT_FAILURE_WINDOW_MS;
    if (count >= LETTLAND_TRANSIENT_FAILURE_LIMIT && spansWindow) {
      return markFailed(
        name,
        `could not be fetched ${String(count)} times since ${firstAt}: ${reason}`,
        keepInstalled,
      );
    }
    logger.warn(
      `lettland plugin ${name} could not be fetched (failure ${String(count)}); it is retried on the next start: ${reason}`,
    );
    return {
      ...state,
      failed: withoutKey(state.failed, name),
      installed: keepInstalled
        ? state.installed
        : withoutKey(state.installed, name),
      transientFailures: {
        ...state.transientFailures,
        [name]: { count, firstAt },
      },
    };
  }

  async function installAt(
    name: string,
    enabled: boolean,
  ): Promise<InstallOutcome> {
    const selection: PluginSourceSelection = { kind: "entry", name };
    const job = installJobs.start({
      target: { kind: "source", source, selection },
      displayName: name,
      run: () => plugins.install(source, selection, { enabled }),
    });
    const settled = (await installJobs.settled(job.id)) ?? job;
    if (settled.state === "succeeded") return { kind: "installed" };
    if (settled.state === "failed") {
      return installJobs.fetchErrorOf(job.id) === null
        ? { kind: "failed", reason: settled.error }
        : { kind: "transient", reason: settled.error };
    }
    return { kind: "cancelled" };
  }

  async function applyOutcome(
    name: string,
    outcome: InstallOutcome,
    keepInstalled = false,
  ): Promise<void> {
    if (outcome.kind === "installed") {
      await save(
        markInstalled(
          name,
          getInstalledPlugin(db, name)?.gitResolvedCommit ?? null,
        ),
      );
    } else if (outcome.kind === "failed") {
      await save(markFailed(name, outcome.reason, keepInstalled));
    } else if (outcome.kind === "transient") {
      await save(markTransient(name, outcome.reason, keepInstalled));
    }
  }

  for (const name of list.plugins) {
    try {
      const row = plugins.list().find((plugin) => plugin.id === name);
      const interrupted = state.bumping[name];
      const record = state.installed[name];
      if (row !== undefined) {
        if (record === undefined || interrupted !== undefined) {
          await save(
            markInstalled(
              name,
              getInstalledPlugin(db, name)?.gitResolvedCommit ?? null,
            ),
          );
        }
        if (
          !row.source.startsWith(repositoryPrefix) ||
          !COMMIT_SHA_PATTERN.test(row.source.slice(repositoryPrefix.length))
        ) {
          continue;
        }
        await applyOutcome(name, await installAt(name, row.enabled), true);
        continue;
      }
      if (interrupted !== undefined) {
        await applyOutcome(
          name,
          await installAt(name, interrupted.previousEnabled),
          true,
        );
        continue;
      }
      if (record !== undefined) continue;
      if (state.failed[name]?.vbbVersion === vbbVersion) continue;
      await applyOutcome(name, await installAt(name, false));
    } catch (error) {
      logger.error(
        { err: error },
        `lettland plugin ${name} was not seeded: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  for (const name of list.plugins) {
    const failure = state.failed[name];
    if (failure?.vbbVersion === vbbVersion) {
      logger.warn(
        `lettland plugin ${name} not installed: ${failure.reason}; see ${displayPath(statePath)}`,
      );
    }
  }
}

export function startLettlandSeed(args: {
  dataDir: string;
  db: DbConnection;
  logger: SeedLogger;
  plugins: SeedPlugins;
  vbbVersion: string;
}): void {
  void loadLettlandSeedList()
    .then((list) => seedLettlandPlugins({ ...args, list }))
    .catch((error: unknown) => {
      args.logger.error(
        { err: error },
        `lettland plugin seeding failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
}
