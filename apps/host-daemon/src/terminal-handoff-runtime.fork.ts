import fs from "node:fs/promises";
import { createAsyncTtlMemo } from "@bb/async-cache";
import {
  formatClientConfigPath,
  parseClientConfig,
  type ClientConfig,
} from "@bb/config/client-config";
import type {
  OpenInTargetRequest,
  WorkspaceOpenTarget,
} from "@bb/host-daemon-contract";
import {
  createWorkspaceOpenTargetRuntime,
  listWorkspaceOpenTargetsWithRuntime,
  openPathInTargetWithRuntime,
  type ListWorkspaceOpenTargetsOptions,
  type OpenPathInTargetArgs,
} from "@bb/local-open-targets";
import { isFsErrorWithCode } from "./fs-errors.js";
import { createRunCommandGate } from "./local-api.fork.js";
import type { HostDaemonLogger } from "./logger.js";
import { userExecutableProcessOptions } from "./user-executable-env.js";

const EMPTY_CLIENT_CONFIG: ClientConfig = { servers: {} };

export async function readClientConfig(dataDir: string): Promise<ClientConfig> {
  try {
    return parseClientConfig(
      JSON.parse(await fs.readFile(formatClientConfigPath(dataDir), "utf8")),
    );
  } catch (error) {
    if (!isFsErrorWithCode(error, "ENOENT")) throw error;
    return EMPTY_CLIENT_CONFIG;
  }
}

export function createTerminalHandoffRuntime(options: {
  dataDir?: string;
  logger?: HostDaemonLogger;
  shellEnv?: () => NodeJS.ProcessEnv;
  listWorkspaceOpenTargets?: (
    query: ListWorkspaceOpenTargetsOptions,
  ) => Promise<WorkspaceOpenTarget[]>;
  openInTarget?: (request: OpenPathInTargetArgs) => Promise<void>;
}) {
  const gate = createRunCommandGate({
    configLoader: {
      load: () =>
        options.dataDir === undefined
          ? Promise.resolve(EMPTY_CLIENT_CONFIG)
          : readClientConfig(options.dataDir),
    },
    logger: options.logger,
  });
  const cache = createAsyncTtlMemo<string | undefined, WorkspaceOpenTarget[]>({
    ttlMs: 60_000,
    maxEntries: 1,
    staleWhileRevalidate: true,
  });
  const runtime = () =>
    createWorkspaceOpenTargetRuntime(
      userExecutableProcessOptions(options.shellEnv?.() ?? {}),
    );
  async function list(query: ListWorkspaceOpenTargetsOptions) {
    const activeRuntime = runtime();
    const load = (args: ListWorkspaceOpenTargetsOptions) =>
      options.listWorkspaceOpenTargets
        ? options.listWorkspaceOpenTargets(args)
        : listWorkspaceOpenTargetsWithRuntime(activeRuntime, args);
    const shellPath = activeRuntime.env?.PATH;
    cache.invalidateWhere((key) => key !== shellPath);
    const baseTargets = await cache.run(shellPath, () => load({}));
    return query.path === undefined
      ? baseTargets
      : load({ path: query.path, baseTargets });
  }
  return {
    async targets(query: ListWorkspaceOpenTargetsOptions = {}) {
      const enabled = await gate.enabled();
      return {
        enabled,
        targets: await gate.filterTargets(await list(query), enabled),
      };
    },
    async open(
      request: OpenInTargetRequest,
      origin: string | null,
      resolve: () => Promise<OpenPathInTargetArgs>,
    ) {
      const denied = await gate.admit(request, origin);
      if (denied) return denied;
      const args = await resolve();
      if (request.command !== undefined) {
        const targets = await list({});
        if (
          !targets.some(
            (target) =>
              target.id === request.targetId &&
              target.kind === "terminal" &&
              target.capabilities.runCommand === true,
          )
        ) {
          return {
            code: "target_unavailable",
            message:
              "No supported terminal is available on the execution machine.",
          };
        }
      }
      await (options.openInTarget
        ? options.openInTarget(args)
        : openPathInTargetWithRuntime(args, runtime()));
      return null;
    },
  };
}

export type TerminalHandoffRuntime = ReturnType<
  typeof createTerminalHandoffRuntime
>;
