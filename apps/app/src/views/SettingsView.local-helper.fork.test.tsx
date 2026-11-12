// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { WorkspaceOpenTarget } from "@bb/host-daemon-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminalRunTargetPreferenceAtom } from "@/lib/workspace-open-target-preference.fork";
import { useRunCommandTargetPreferenceControl } from "./run-command-target-preference.fork";
import {
  LocalOpenTargetPreferenceControl,
  LocalOpenTargetSettingsSection,
} from "./SettingsView";

const vscodeTarget: WorkspaceOpenTarget = {
  capabilities: {
    openDirectory: true,
    openFile: true,
    openFileAtLine: true,
  },
  id: "vscode",
  kind: "editor",
  label: "VS Code",
};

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

const defaultAppTarget: WorkspaceOpenTarget = {
  capabilities: {
    openDirectory: true,
    openFile: true,
    openFileAtLine: true,
  },
  id: "default-app",
  kind: "default-app",
  label: "Default App",
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function TerminalDefaultControl({
  targets,
}: {
  targets: WorkspaceOpenTarget[];
}) {
  const preference = useRunCommandTargetPreferenceControl();
  return <LocalOpenTargetPreferenceControl {...preference} targets={targets} />;
}

function renderTerminalControl(targets: WorkspaceOpenTarget[]) {
  const store = createStore();
  render(
    <Provider store={store}>
      <TerminalDefaultControl targets={targets} />
    </Provider>,
  );
  return { store };
}

describe("LocalOpenTargetSettingsSection", () => {
  it("keeps the terminal default out of the file preferences", () => {
    render(
      <LocalOpenTargetSettingsSection
        accessState="available"
        directoryTargetId={null}
        fileTargetId={null}
        hasDaemon={true}
        onDirectoryTargetChange={vi.fn()}
        onFileTargetChange={vi.fn()}
        onRequestAccess={vi.fn(async () => true)}
        targets={[vscodeTarget, terminalTarget, defaultAppTarget]}
      />,
    );

    expect(screen.queryByText("Directory default")).not.toBeNull();
    expect(screen.queryByText("File default")).not.toBeNull();
    expect(screen.queryByText("Terminal default")).toBeNull();
  });
});

describe("terminal default control", () => {
  it("lists only run-capable targets in the terminal dropdown", async () => {
    const { store } = renderTerminalControl([
      vscodeTarget,
      terminalTarget,
      defaultAppTarget,
    ]);

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Terminal default" }),
      { button: 0 },
    );
    const menu = await screen.findByRole("menu");
    const menuItems = within(menu);

    expect(
      menuItems.getByRole("menuitem", { name: "Terminal" }),
    ).not.toBeNull();
    expect(menuItems.queryByRole("menuitem", { name: "VS Code" })).toBeNull();
    expect(
      menuItems.queryByRole("menuitem", { name: "Default App" }),
    ).toBeNull();

    const onPreferenceChange = vi.fn();
    store.sub(terminalRunTargetPreferenceAtom, onPreferenceChange);
    fireEvent.click(menuItems.getByRole("menuitem", { name: "Terminal" }));
    expect(onPreferenceChange).toHaveBeenCalledTimes(1);
    expect(store.get(terminalRunTargetPreferenceAtom)).toBe("terminal");
  });

  it("reports the terminal dropdown unavailable without run-capable targets", async () => {
    renderTerminalControl([vscodeTarget]);

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Terminal default" }),
      { button: 0 },
    );

    expect(
      await screen.findByText("No local terminal can run commands."),
    ).not.toBeNull();
  });
});
