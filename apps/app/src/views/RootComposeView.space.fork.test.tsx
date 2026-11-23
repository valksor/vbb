// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { defaultAppSettings } from "@bb/domain";
import { makeProjectWithThreadsResponse } from "@/test/fixtures/projects";
import { resetFixedPanelTabsStateForTest } from "@/lib/fixed-panel-tabs";
import { resetPluginSlotStoreForTest } from "@/lib/plugin-slots";
import { DefaultPaneContextProvider } from "@/views/thread-detail/PaneContext";
import { RootComposeView } from "./RootComposeView";

const SPACES = vi.hoisted(() => [
  {
    id: "spc_bbbbbbbbbb",
    name: "Beta",
    brief: "",
    briefUpdatedBy: null,
    directory: "/data/spaces/spc_bbbbbbbbbb",
    directoryRoot: null,
    directoryLocked: false,
    projectIds: [],
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "spc_aaaaaaaaaa",
    name: "Alpha",
    brief: "",
    briefUpdatedBy: null,
    directory: "/data/spaces/spc_aaaaaaaaaa",
    directoryRoot: null,
    directoryLocked: false,
    projectIds: [],
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
  },
]);

const appCommandHandlers = vi.hoisted(
  () => new Map<string, () => boolean | void>(),
);

vi.mock("@/components/commands/AppCommandProvider", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/components/commands/AppCommandProvider")
  >()),
  useAppCommandHandler: (command: string, handler: () => boolean | void) => {
    appCommandHandlers.set(command, handler);
  },
  useAppCommandShortcut: () => null,
}));
vi.mock("@bb/shared-ui/hooks/use-compact-viewport", () => ({
  useIsCompactViewport: () => false,
}));
vi.mock("@/components/secondary-panel/SecondaryPanelLayout", () => ({
  SecondaryPanelLayout: ({ main }: { main: ReactNode }) => main,
}));
vi.mock("@/views/RootComposeSecondaryContent", async () => {
  const { ContractSecondaryPanel } =
    await import("@/test/panel-controller-contract");
  return {
    useRootComposePinnedPanelToggleBoxClassName: () => "",
    RootComposeSecondaryContent: ({
      children,
      secondaryPanel,
    }: {
      children: ReactNode;
      secondaryPanel: Parameters<typeof ContractSecondaryPanel>[0];
    }) => (
      <>
        {children}
        <ContractSecondaryPanel {...secondaryPanel} />
      </>
    ),
  };
});
vi.mock("@/components/promptbox/NewThreadPromptBox", () => ({
  NewThreadPromptBox: (props: { modeConfig?: { spaceControl?: ReactNode } }) => (
    <div data-testid="new-thread-prompt-box">
      {props.modeConfig?.spaceControl ?? null}
    </div>
  ),
}));
vi.mock("@/hooks/queries/thread-terminal-queries", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/hooks/queries/thread-terminal-queries")
  >()),
  useTerminals: () => ({ data: undefined }),
  useEnvironmentTerminals: () => ({ data: undefined }),
  useCloseTerminal: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/queries/environment-provider-queries", () => ({
  useSystemEnvironmentProviders: () => ({ providers: [] }),
}));
vi.mock("@/hooks/queries/machine-provider-queries", () => ({
  useSystemMachineProviders: () => ({ providers: [] }),
}));
vi.mock("@/hooks/queries/plugin-settings-queries", () => ({
  usePluginList: () => ({ data: { plugins: [] } }),
}));
vi.mock("@/lib/sdk", () => ({
  sdk: {
    system: {
      experimental_recordTelemetryEvent: vi.fn().mockResolvedValue(undefined),
    },
  },
}));
vi.mock("@/hooks/queries/sidebar-navigation-query", () => ({
  useSidebarNavigation: () => ({
    data: {
      sections: [],
      spaces: SPACES,
      projects: [],
      personalProject: makeProjectWithThreadsResponse({
        id: "personal",
        kind: "personal",
        name: "Personal",
        sources: [],
        threads: [],
      }),
    },
    isError: false,
    isLoading: false,
    isPending: false,
    isSuccess: true,
    isPlaceholderData: false,
  }),
}));
vi.mock("@/hooks/queries/host-queries", () => ({
  useHosts: () => ({ data: [] }),
  selectHosts: <T,>(hosts: T[] | undefined) => hosts ?? [],
  selectPrimaryHost: () => null,
}));
vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemProviders: () => ({ data: undefined }),
  useSystemProviderStates: () => ({ data: undefined, isPending: false }),
  useKnownProviderModelCatalogScope: () => undefined,
  useHostProviderCliStatus: () => ({ data: undefined }),
  useProviderDirectory: () => ({ data: undefined }),
  useSystemConfig: () => ({
    data: {
      primaryHostId: null,
      generalSettings: defaultAppSettings,
      experiments: { threadContextCard: false },
    },
  }),
  useSystemExecutionOptions: () => ({
    data: undefined,
    isLoading: true,
    isError: false,
    isPlaceholderData: false,
  }),
}));
vi.mock("@/hooks/queries/thread-panel-queries", () => ({
  useThreadStorageFiles: () => ({
    data: undefined,
    error: null,
    isLoading: false,
    refetch: vi.fn(),
  }),
  useThreadStorageFilePreview: () => ({
    data: undefined,
    error: null,
    isLoading: false,
  }),
}));
vi.mock("@/hooks/queries/project-queries", () => ({
  stripProjectThreads: (project: unknown) => project,
  useProjectPromptHistory: () => ({ data: [] }),
  useProjectSourceBranches: () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/hooks/queries/project-default-execution-options-query", () => ({
  useProjectDefaultExecutionOptions: () => ({ data: undefined }),
}));
vi.mock("@/hooks/mutations/project-mutations", () => ({
  useUploadPromptAttachment: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useQuickCreateProject", () => ({
  useQuickCreateProjectController: () => ({
    hostId: null,
    hostName: null,
    hosts: [],
    isAvailable: false,
    isCreating: false,
    openCreateDialog: vi.fn(),
    platform: null,
    projectPathDialog: { isOpen: false, onOpenChange: vi.fn(), target: null },
    submitProjectPath: vi.fn(),
  }),
}));
vi.mock("@/components/dialogs/ProjectMachineSetupDialog", () => ({
  ProjectMachineSetupDialog: () => null,
}));


beforeEach(() => {
  appCommandHandlers.clear();
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetFixedPanelTabsStateForTest();
  resetPluginSlotStoreForTest();
});

afterEach(() => {
  cleanup();
  resetPluginSlotStoreForTest();
});

function renderRootCompose(state: unknown, store = createStore()) {
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: (
          <DefaultPaneContextProvider
            paneId="main"
            onRequestClose={null}
            navigateInPane={() => {}}
          >
            <RootComposeView />
          </DefaultPaneContextProvider>
        ),
      },
    ],
    { initialEntries: [{ pathname: "/", state }] },
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <Provider store={store}>
        <RouterProvider router={router} />
      </Provider>
    </QueryClientProvider>,
  );
  return router;
}

describe("RootComposeView Space preselection", () => {
  it("opens the composer with the Space from the toCompose placement", async () => {
    const router = renderRootCompose({
      focusPrompt: true,
      placement: {
        sectionId: null,
        pinned: false,
        experimental_spaceId: "spc_aaaaaaaaaa",
      },
    });
    expect(
      await screen.findByRole("button", { name: "Space: Alpha" }),
    ).toBeTruthy();
    expect(router.state.location.state).toBeNull();
  });

  it("starts with No Space when the composer opens without a placement", async () => {
    renderRootCompose({ focusPrompt: true });
    expect(
      await screen.findByRole("button", { name: "Space: No Space" }),
    ).toBeTruthy();
  });

  it("lets the user change a preselected Space", async () => {
    renderRootCompose({
      placement: {
        sectionId: null,
        pinned: false,
        experimental_spaceId: "spc_aaaaaaaaaa",
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Space: Alpha" }));
    fireEvent.click(screen.getByRole("option", { name: "Beta" }));
    expect(
      await screen.findByRole("button", { name: "Space: Beta" }),
    ).toBeTruthy();
  });

  it("does not carry the Space into the next composer", async () => {
    const store = createStore();
    renderRootCompose(
      {
        placement: {
          sectionId: null,
          pinned: false,
          experimental_spaceId: "spc_aaaaaaaaaa",
        },
      },
      store,
    );
    await screen.findByRole("button", { name: "Space: Alpha" });
    cleanup();
    renderRootCompose({ focusPrompt: true }, store);
    expect(
      await screen.findByRole("button", { name: "Space: No Space" }),
    ).toBeTruthy();
  });
});
