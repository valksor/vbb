import { BRAND_APP_COMMAND_NAMES, BRAND_CLI } from "@bb/config/brand";
import type { PluginCliContributionEntry } from "./plugin-cli-proxy.js";

export function warnReservedPluginCommands(
  contributions: readonly PluginCliContributionEntry[],
  write: (message: string) => void = (message) => console.error(message),
): void {
  for (const entry of contributions) {
    if (BRAND_APP_COMMAND_NAMES.includes(entry.name)) {
      write(
        `Warning: plugin "${entry.pluginId}" registers the command "${entry.name}", which ${BRAND_CLI} runs as an app command. Run the plugin's command as "${BRAND_CLI} plugin run ${entry.pluginId}". "${BRAND_CLI} ${entry.name}" runs the app command.`,
      );
    }
  }
}
