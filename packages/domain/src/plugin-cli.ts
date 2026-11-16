import {
  BRAND_APP_COMMANDS,
  BRAND_CLI,
  brandCommand,
} from "./plugin-cli.fork.js";

export {
  BRAND_APP_COMMANDS,
  BRAND_CLI,
  BRAND_PRODUCT,
  brandCommand,
} from "./plugin-cli.fork.js";

export const RESERVED_BB_CLI_COMMANDS: readonly string[] = [
  "browser",
  "diagnostics",
  "environment",
  "file",
  "guide",
  "help",
  "machine",
  "maintenance",
  "marketplace",
  "plugin",
  "project",
  "prompt-history",
  "provider",
  "run-in-terminal",
  "server",
  "settings",
  "skill",
  "space",
  "spend",
  "status",
  "terminal",
  "terminal-handoff",
  "theme",
  "thread",
  "updates",
  "voice",
];

export function pluginCliCall(pluginId: string, name: string): string {
  if (
    RESERVED_BB_CLI_COMMANDS.includes(name) ||
    BRAND_APP_COMMANDS.includes(name)
  )
    return brandCommand(`plugin run ${pluginId}`);
  return `${BRAND_CLI} ${name}`;
}
