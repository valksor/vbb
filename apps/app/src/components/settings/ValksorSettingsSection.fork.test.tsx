// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { WorkspaceOpenTarget } from "@bb/host-daemon-contract";
import type { InstalledPlugin } from "@bb/server-contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  coldStorageStatusQueryKey,
  mcpConfigQueryKey,
  pluginListQueryKey,
} from "@/hooks/queries/query-keys";
import { makeInstalledPlugin } from "@/test/fixtures/plugins";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { useRunCommandTargetPreferenceControl } from "@/views/run-command-target-preference.fork";
import {
  GeneralSettingsSection,
  LocalOpenTargetPreferenceControl,
  LocalOpenTargetSettingsSection,
} from "@/views/SettingsView";
import { ArchivedThreadsSettingsSection } from "./ArchivedThreadsSettingsSection";
import { CLAUDE_CODE_PLUGIN_ID } from "./claude-code-plugin.fork";
import { ValksorSettingsSection } from "./ValksorSettingsSection.fork";

const terminalTarget: WorkspaceOpenTarget = {
  capabilities: {
    openDirectory: true,
    openFile: true,
    openFileAtLine: true,
    runCommand: true,
  },
  id: "terminal",
  kind: "terminal",
  label: "Terminal",
};

const COLD_STORAGE_STATUS = {
  autoVacuumMode: "none",
  coldThreadCount: 0,
  eligibleCount: 0,
  enabled: false,
  lastFailure: null,
  moveAfterDays: 30,
  movedBytes: 0,
  nextRetryAt: null,
  pendingMoveCount: 0,
  restoredBytes: 0,
  returnedBytes: 0,
  storage: {
    databaseBytes: 0,
    databaseFreelistBytes: 0,
    databaseWalBytes: 0,
    liveColdArchiveBytes: 0,
    liveColdArchiveFiles: 0,
    obsoleteColdArchiveBytes: 0,
    obsoleteColdArchiveFiles: 0,
  },
} as const;

type AccessState = "available" | "unavailable" | "permission-required";

function TerminalDefaultControl() {
  const preference = useRunCommandTargetPreferenceControl();
  return (
    <LocalOpenTargetPreferenceControl
      {...preference}
      targets={[terminalTarget]}
    />
  );
}

function renderValksor({
  accessState = "available",
  hasDaemon = true,
  plugins = [],
}: {
  accessState?: AccessState;
  hasDaemon?: boolean;
  plugins?: InstalledPlugin[];
}) {
  const harness = createQueryClientTestHarness({
    queries: { staleTime: Infinity },
  });
  harness.queryClient.setQueryData(pluginListQueryKey(true), plugins);
  harness.queryClient.setQueryData(mcpConfigQueryKey(), {
    text: '{"mcpServers":{}}',
    sha256: null,
    validationError: null,
  });
  harness.queryClient.setQueryData(
    coldStorageStatusQueryKey(),
    COLD_STORAGE_STATUS,
  );
  render(
    <MemoryRouter initialEntries={["/settings/valksor"]}>
      <ValksorSettingsSection
        accessState={accessState}
        hasDaemon={hasDaemon}
        terminalControl={<TerminalDefaultControl />}
      />
    </MemoryRouter>,
    { wrapper: harness.wrapper },
  );
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({}, { status: 404 })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ValksorSettingsSection", () => {
  it("shows the quick replies and cold storage rows", () => {
    renderValksor({});

    expect(screen.getByText("Quick replies")).not.toBeNull();
    expect(screen.getByText("MCP servers")).not.toBeNull();
    expect(
      screen.getByText("Move archived history to cold storage"),
    ).not.toBeNull();
    expect(screen.getByText("Move archived history after")).not.toBeNull();
  });

  describe("terminal default", () => {
    it("is hidden while local access is unavailable", () => {
      renderValksor({ accessState: "unavailable", hasDaemon: false });

      expect(screen.queryByText("Terminal default")).toBeNull();
      expect(screen.queryByText("Terminal")).toBeNull();
    });

    it("links to Settings → Files when the daemon is missing", () => {
      renderValksor({ accessState: "permission-required", hasDaemon: false });

      expect(screen.getByText("Terminal default")).not.toBeNull();
      expect(
        screen
          .getByRole("link", { name: "Settings → Files" })
          .getAttribute("href"),
      ).toBe("/settings/files");
      expect(
        screen.queryByRole("button", { name: "Terminal default" }),
      ).toBeNull();
    });

    it("shows the dropdown when the daemon is present", () => {
      renderValksor({ accessState: "available", hasDaemon: true });

      expect(
        screen.getByRole("button", { name: "Terminal default" }),
      ).not.toBeNull();
      expect(
        screen.queryByRole("link", { name: "Settings → Files" }),
      ).toBeNull();
    });
  });

  describe("Claude Code profiles", () => {
    it("links to the plugin page when the plugin is enabled", () => {
      renderValksor({
        plugins: [makeInstalledPlugin({ id: CLAUDE_CODE_PLUGIN_ID })],
      });

      expect(screen.getByText("Claude Code profiles")).not.toBeNull();
      expect(
        screen.getByRole("link", { name: "Open" }).getAttribute("href"),
      ).toBe("/settings/plugins/provider-claude-code");
    });

    it("is hidden when the plugin is disabled", () => {
      renderValksor({
        plugins: [
          makeInstalledPlugin({ enabled: false, id: CLAUDE_CODE_PLUGIN_ID }),
        ],
      });

      expect(screen.queryByText("Claude Code profiles")).toBeNull();
    });

    it("is hidden when the plugin is absent", () => {
      renderValksor({ plugins: [makeInstalledPlugin({ id: "other-plugin" })] });

      expect(screen.queryByText("Claude Code profiles")).toBeNull();
    });
  });
});

describe("moved settings in their old sections", () => {
  it("keeps quick replies out of General", () => {
    render(
      <GeneralSettingsSection
        resumeThreadsAfterRestart={false}
        onResumeThreadsAfterRestartChange={vi.fn()}
        confirmThreadArchive={true}
        onConfirmThreadArchiveChange={vi.fn()}
        keepHistoryAfterContextClear={false}
        onKeepHistoryAfterContextClearChange={vi.fn()}
        summarizeShellCommands={true}
        onSummarizeShellCommandsChange={vi.fn()}
        desktopBrowserAvailable={false}
        generalSettingsDisabled={false}
        terminalCopyOnSelect={true}
        onTerminalCopyOnSelectChange={vi.fn()}
        managedBranchPrefix="bb/"
        navigateToThreadAfterCreate={false}
        onManagedBranchPrefixChange={vi.fn()}
        onNavigateToThreadAfterCreateChange={vi.fn()}
        onOpenLinksInAppBrowserChange={vi.fn()}
        onReplaySetupGuide={vi.fn()}
        onRewriteLocalhostLinksChange={vi.fn()}
        onSteerActiveThreadOnEnterChange={vi.fn()}
        openLinksInAppBrowser={false}
        rewriteLocalhostLinks={false}
        steerActiveThreadOnEnter={false}
      />,
    );

    expect(screen.getByText("Thread archive confirmation")).not.toBeNull();
    expect(screen.queryByText("Quick replies")).toBeNull();
  });

  it("keeps the terminal default out of Files", () => {
    render(
      <LocalOpenTargetSettingsSection
        accessState="available"
        directoryTargetId={null}
        fileTargetId={null}
        hasDaemon={true}
        onDirectoryTargetChange={vi.fn()}
        onFileTargetChange={vi.fn()}
        onRequestAccess={vi.fn(async () => true)}
        targets={[terminalTarget]}
      />,
    );

    expect(screen.getByText("File default")).not.toBeNull();
    expect(screen.queryByText("Terminal default")).toBeNull();
  });

  it("keeps cold storage out of Archived threads", () => {
    const harness = createQueryClientTestHarness({
      queries: { staleTime: Infinity },
    });
    harness.queryClient.setQueryData(
      coldStorageStatusQueryKey(),
      COLD_STORAGE_STATUS,
    );
    render(
      <MemoryRouter initialEntries={["/settings/archived"]}>
        <ArchivedThreadsSettingsSection />
      </MemoryRouter>,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByText("Archived threads")).not.toBeNull();
    expect(screen.queryByText("Cold storage")).toBeNull();
    expect(
      screen.queryByText("Move archived history to cold storage"),
    ).toBeNull();
  });
});
