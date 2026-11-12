import type { EnvLoaderArgs } from "./env.js";
import { loadServerPortValue } from "./ports.js";
import { BB_LOOPBACK_HOST } from "./runtime.js";

export function resolveCliDefaultServerUrl(
  args: EnvLoaderArgs & { repoRoot?: string; variables: NodeJS.ProcessEnv },
  fallback: string,
): string {
  if (args.variables.BB_SERVER_PORT === undefined) {
    return fallback;
  }
  const { variables, ...loaderArgs } = args;
  return `http://${BB_LOOPBACK_HOST}:${loadServerPortValue({ ...loaderArgs, env: variables })}`;
}
