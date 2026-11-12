// @vitest-environment jsdom
/// <reference types="vitest/jsdom" />

import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { InstalledPlugin } from "@bb/server-contract";
import {
  pluginListQueryKey,
  systemCliCommandQueryKey,
  systemConfigQueryKey,
} from "@/hooks/queries/query-keys";
import {
  resetPluginSlotStoreForTest,
  setPluginSlotRegistrations,
} from "@/lib/plugin-slots";
import {
  makeInstalledPlugin,
  makePluginRegistrationSet,
} from "@/test/fixtures/plugins";
import { makeSystemConfig } from "@/test/fixtures/system-config";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { CLAUDE_CODE_PLUGIN_ID } from "./claude-code-plugin.fork";
import { useSettingsSearchConditions } from "./useSettingsSearchConditions";

const LOCAL_URL = "http://localhost:3000/";

function renderConditions(args: {
  cliCommandSupported: boolean;
  performanceDiagnosticsAvailable: boolean;
  telemetryAvailable?: boolean | "absent";
  plugins?: InstalledPlugin[];
}): string[] {
  const { queryClient, wrapper } = createQueryClientTestHarness({
    queries: { staleTime: Infinity },
  });
  const config = makeSystemConfig({
    performanceDiagnosticsAvailable: args.performanceDiagnosticsAvailable,
    telemetryAvailable:
      args.telemetryAvailable === "absent" ||
      args.telemetryAvailable === undefined
        ? false
        : args.telemetryAvailable,
  });
  if (args.telemetryAvailable === "absent") delete config.telemetryAvailable;
  queryClient.setQueryData(systemConfigQueryKey(), config);
  queryClient.setQueryData(pluginListQueryKey(true), args.plugins ?? []);
  queryClient.setQueryData(systemCliCommandQueryKey(), {
    installedPath: null,
    onPath: false,
    shadowedBy: null,
    supported: args.cliCommandSupported,
  });
  const { result } = renderHook(() => useSettingsSearchConditions(), {
    wrapper,
  });
  return [...result.current].sort();
}

afterEach(() => {
  cleanup();
  resetPluginSlotStoreForTest();
  jsdom.reconfigure({ url: LOCAL_URL });
});

describe("useSettingsSearchConditions", () => {
  it("meets no condition in a plain browser on localhost without plugins", () => {
    jsdom.reconfigure({ url: LOCAL_URL });

    expect(
      renderConditions({
        cliCommandSupported: false,
        performanceDiagnosticsAvailable: false,
      }),
    ).toEqual([]);
  });

  it("meets the conditions the server, the address, and plugins satisfy", () => {
    jsdom.reconfigure({ url: "http://192.168.1.20:3000/" });
    setPluginSlotRegistrations(
      "inkwell",
      makePluginRegistrationSet({
        threadLists: [{ id: "inbox", title: "Inbox", component: () => null }],
        sourceCodeRenderers: [
          { id: "source", title: "Inkwell source", component: () => null },
        ],
        diffRenderers: [
          { id: "diffs", title: "Inkwell diffs", component: () => null },
        ],
        fileOpeners: [
          {
            id: "editor",
            title: "Inkwell editor",
            extensions: ["md"],
            component: () => null,
          },
        ],
      }),
    );

    expect(
      renderConditions({
        cliCommandSupported: true,
        performanceDiagnosticsAvailable: true,
      }),
    ).toEqual([
      "cliCommand",
      "diffRenderers",
      "fileOpeners",
      "localhostLinkRewrite",
      "performanceDiagnostics",
      "sourceCodeRenderers",
      "threadLists",
    ]);
  });

  it.each([
    [true, ["telemetry"]],
    [false, []],
    ["absent", ["telemetry"]],
  ] as const)(
    "meets the telemetry condition only when the server reports it (%s)",
    (telemetryAvailable, expected) => {
      jsdom.reconfigure({ url: LOCAL_URL });

      expect(
        renderConditions({
          cliCommandSupported: false,
          performanceDiagnosticsAvailable: false,
          telemetryAvailable,
        }),
      ).toEqual(expected);
    },
  );

  it.each([
    ["enabled", [makeInstalledPlugin({ id: CLAUDE_CODE_PLUGIN_ID })], true],
    [
      "disabled",
      [makeInstalledPlugin({ enabled: false, id: CLAUDE_CODE_PLUGIN_ID })],
      false,
    ],
    ["absent", [makeInstalledPlugin({ id: "other-plugin" })], false],
  ] as const)(
    "meets the claudeCodeProfiles condition only for an enabled Claude Code plugin (%s)",
    (_name, plugins, expected) => {
      jsdom.reconfigure({ url: LOCAL_URL });

      const conditions = renderConditions({
        cliCommandSupported: false,
        performanceDiagnosticsAvailable: false,
        plugins: [...plugins],
      });

      expect(conditions.includes("claudeCodeProfiles")).toBe(expected);
    },
  );
});
