import type { McpServerConfig } from "@bb/config/mcp";
import { mcpEnvironmentMissing } from "./errors.js";

const stdioEnvironmentNames = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "WINDIR",
] as const;

const referencePattern = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu;

export interface ResolveMcpEnvironmentArgs {
  serverName: string;
  config: McpServerConfig;
  effectiveEnv: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface ResolvedMcpEnvironment {
  env: Record<string, string>;
  headers: Record<string, string>;
}

export function resolveMcpEnvironment(
  args: ResolveMcpEnvironmentArgs,
): ResolvedMcpEnvironment {
  const platform = args.platform ?? process.platform;
  const lookup = createEnvironmentLookup(args.effectiveEnv, platform);
  const env =
    args.config.type === "stdio"
      ? inheritedStdioEnvironment(lookup, platform)
      : {};
  const configuredEnv = args.config.type === "stdio" ? args.config.env : {};
  for (const [name, value] of Object.entries(configuredEnv)) {
    env[canonicalEnvironmentName(name, lookup, platform)] = interpolate(
      value,
      args.serverName,
      lookup,
      platform,
    );
  }
  const configuredHeaders =
    args.config.type === "stdio" ? {} : args.config.headers;
  const headers = Object.fromEntries(
    Object.entries(configuredHeaders).map(([name, value]) => [
      name,
      interpolate(value, args.serverName, lookup, platform),
    ]),
  );
  return { env, headers };
}

function createEnvironmentLookup(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined) continue;
    const canonicalName = platform === "win32" ? name.toUpperCase() : name;
    const existing = lookup.get(canonicalName);
    if (existing !== undefined && existing !== value) {
      throw new Error(`MCP host environment has ambiguous variable "${name}".`);
    }
    lookup.set(canonicalName, value);
  }
  return lookup;
}

function inheritedStdioEnvironment(
  lookup: ReadonlyMap<string, string>,
  platform: NodeJS.Platform,
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of stdioEnvironmentNames) {
    const value = lookup.get(platform === "win32" ? name.toUpperCase() : name);
    if (value !== undefined) environment[name] = value;
  }
  return environment;
}

function canonicalEnvironmentName(
  name: string,
  lookup: ReadonlyMap<string, string>,
  platform: NodeJS.Platform,
): string {
  if (platform !== "win32") return name;
  const upperName = name.toUpperCase();
  for (const allowedName of stdioEnvironmentNames) {
    if (allowedName.toUpperCase() === upperName) return allowedName;
  }
  return lookup.has(upperName) ? upperName : name;
}

function interpolate(
  value: string,
  serverName: string,
  environment: ReadonlyMap<string, string>,
  platform?: NodeJS.Platform,
): string {
  return value.replace(referencePattern, (_match, name: string) => {
    const resolved = environment.get(
      (platform ?? process.platform) === "win32" ? name.toUpperCase() : name,
    );
    if (resolved === undefined) throw mcpEnvironmentMissing(serverName, name);
    return resolved;
  });
}
