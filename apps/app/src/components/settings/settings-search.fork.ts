import type { SettingsSearchSection } from "./settings-search";

export const VALKSOR_SETTINGS_SEARCH_INDEX: { valksor: SettingsSearchSection } =
  {
    valksor: {
      keywords: ["vbb", "fork", "valksor"],
      settings: [
        {
          title: "Spaces",
          keywords: [
            "space",
            "workspace",
            "directory",
            "allowed projects",
            "routing",
            "archive",
            "brief",
          ],
        },
        {
          title: "MCP servers",
          keywords: [
            "mcp",
            "model context protocol",
            "servers",
            "json",
            "configuration",
            "tools",
          ],
        },
        {
          title: "Quick replies",
          keywords: [
            "continue",
            "canned",
            "messages",
            "composer",
            "alias",
            "label",
          ],
        },
        {
          title: "Terminal default",
          keywords: ["run command", "terminal", "shell"],
          when: "filePreferences",
        },
        {
          title: "Move archived history to cold storage",
          keywords: ["cold storage", "database size", "history", "bb.db"],
        },
        {
          title: "Move archived history after",
          keywords: ["cold storage", "retention", "days"],
        },
        {
          title: "Claude Code profiles",
          keywords: ["claude code", "profile", "account", "config directory"],
          when: "claudeCodeProfiles",
        },
      ],
    },
  };
