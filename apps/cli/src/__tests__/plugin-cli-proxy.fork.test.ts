import { describe, expect, it } from "vitest";
import { BRAND_APP_COMMAND_NAMES } from "@bb/config/brand";
import { BRAND_APP_COMMANDS, pluginCliCall } from "@bb/domain/plugin-cli";
import type { PluginCliContributionEntry } from "../plugin-cli-proxy.js";
import { warnReservedPluginCommands } from "../plugin-cli-proxy.fork.js";

function entry(name: string): PluginCliContributionEntry {
  return { name, pluginId: "tasks-fork" } as PluginCliContributionEntry;
}

describe("warnReservedPluginCommands", () => {
  it("tells the plugin's user to run vbb plugin run <id>, and what the app command does", () => {
    const messages: string[] = [];

    warnReservedPluginCommands([entry("start")], (message) =>
      messages.push(message),
    );

    expect(messages).toEqual([
      'Warning: plugin "tasks-fork" registers the command "start", which vbb runs as an app command. Run the plugin\'s command as "vbb plugin run tasks-fork". "vbb start" runs the app command.',
    ]);
  });

  it("stays silent for a name that is not an app command", () => {
    const messages: string[] = [];

    warnReservedPluginCommands([entry("tasks")], (message) =>
      messages.push(message),
    );

    expect(messages).toEqual([]);
  });

  it("warns for every app command name, and the hint the plugin list prints runs the plugin", () => {
    expect([...BRAND_APP_COMMANDS]).toEqual([...BRAND_APP_COMMAND_NAMES]);
    for (const name of BRAND_APP_COMMAND_NAMES) {
      const messages: string[] = [];
      warnReservedPluginCommands([entry(name)], (message) =>
        messages.push(message),
      );
      expect(messages).toHaveLength(1);
      expect(pluginCliCall("tasks-fork", name)).toBe(
        "vbb plugin run tasks-fork",
      );
    }
  });
});
