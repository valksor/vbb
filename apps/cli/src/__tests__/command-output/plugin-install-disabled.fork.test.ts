import { describe, expect, it, vi } from "vitest";
import {
  collectLogPayloads,
  runCommand,
  setupCommandOutputTestEnvironment,
  type CommandRegistrar,
} from "../helpers/command-output-harness.js";
import { registerPluginCommands } from "../../commands/plugin.js";

const installedPlugin = {
  id: "tasks-fork",
  source: "git:https://github.com/lettland/bb-plugins.git@abc",
  rootDir: "/plugins/tasks-fork",
  version: "1.0.0",
  provenance: "direct",
  isOrphanedBuiltin: false,
  publisherLabel: null,
  sourceDisplay: "git",
  sourceNotice: null,
  updateState: {},
  enabled: false,
  description: "Tasks",
  name: "Tasks",
  screenshots: [],
  collections: [],
  icon: null,
  iconUrl: null,
  status: "disabled",
  statusDetail: null,
  handlerStats: { count: 0, totalMs: 0, maxMs: 0, errorCount: 0 },
  services: [],
  schedules: [],
  cliCommand: null,
  capabilities: [],
  hasSettings: false,
  app: { hasApp: false, bundle: null },
  logoUrl: null,
  logoDarkUrl: null,
  providerIds: [],
  icons: {},
};

const searchResult = {
  entryId: "linear",
  pluginId: "linear",
  displayName: "Linear",
  description: "Linear issue tools",
  icon: null,
  iconUrl: null,
  iconTinted: false,
  category: "Developer tools",
  screenshots: [],
  collections: [],
  source: "builtin:linear",
  repositoryUrl: null,
  marketplace: "bb-official",
  marketplaceDisplayName: "BB Official",
  publisherKey: "bb-official",
  publisherLabel: "BB Official",
  official: true,
  author: null,
  installed: false,
  installedByDefault: false,
  conflictingInstallSource: null,
  installs: null,
  compatible: true,
  incompatibleReason: null,
};

function json(value: object): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("plugin install --disabled", () => {
  setupCommandOutputTestEnvironment();
  const register: CommandRegistrar = (program) =>
    registerPluginCommands(program, () => "http://server");
  const source = "git:github.com/acme/bb-plugins@main";

  it("sends enabled false and stays quiet when the plugin was installed disabled", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ ok: true, plugin: installedPlugin }),
    );

    await runCommand(
      [
        "plugin",
        "install",
        source,
        "--plugin",
        "tasks-fork",
        "--disabled",
        "--yes",
      ],
      register,
    );

    expect(
      JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body)),
    ).toEqual({
      source,
      selection: { kind: "entry", name: "tasks-fork" },
      enabled: false,
    });
    const output = collectLogPayloads(vi.mocked(console.log)).join("\n");
    expect(output).toContain("Installed:");
    expect(output).not.toContain("left enabled");
  });

  it("says so when an already installed plugin kept its enabled state", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ ok: true, plugin: { ...installedPlugin, enabled: true } }),
    );

    await runCommand(
      ["plugin", "install", source, "--disabled", "--yes"],
      register,
    );

    expect(collectLogPayloads(vi.mocked(console.log)).join("\n")).toContain(
      "tasks-fork was already installed; left enabled.",
    );
  });

  it("omits enabled without the flag", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ ok: true, plugin: { ...installedPlugin, enabled: true } }),
    );

    await runCommand(["plugin", "install", source, "--yes"], register);

    expect(
      JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body)),
    ).toEqual({ source });
  });

  it("refuses --disabled for a catalog entry instead of ignoring it", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ results: [searchResult] }));
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        plan: {
          kind: "bundled",
          entryId: "linear",
          pluginId: "linear",
          displayName: "Linear",
          source: "builtin:linear",
          compatible: true,
          incompatibleReason: null,
        },
      }),
    );

    await expect(
      runCommand(
        ["plugin", "install", "linear", "--disabled", "--yes"],
        register,
      ),
    ).rejects.toThrowError("process.exit:1");

    expect(
      vi
        .mocked(console.error)
        .mock.calls.map((args) => args.join(" "))
        .join("\n"),
    ).toMatch(
      /catalog entry; --disabled applies to git:, path:, builtin:, and npm:/,
    );
    expect(
      vi
        .mocked(fetch)
        .mock.calls.some((call) =>
          String(call[0]).endsWith("/plugin-catalog/install"),
        ),
    ).toBe(false);
  });
});
