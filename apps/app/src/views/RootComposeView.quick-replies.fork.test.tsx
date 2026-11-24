// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Provider, createStore } from "jotai";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { defaultAppSettings } from "@bb/domain";
import type { ServerAccessStatus } from "@bb/server-contract";
import { PERSONAL_WORKSPACE_ENVIRONMENT_PROVIDER_ID } from "@bb/client-core";
import { makeProjectWithThreadsResponse } from "@/test/fixtures/projects";
import { resetFixedPanelTabsStateForTest } from "@/lib/fixed-panel-tabs";
import { resetPluginSlotStoreForTest } from "@/lib/plugin-slots";
import { getPromptDraftAccessor } from "@/hooks/usePromptDraftStorage";
import { quickRepliesAtom } from "@/components/promptbox/banner/quick-replies-preference";
import { DefaultPaneContextProvider } from "@/views/thread-detail/PaneContext";
import { RootComposeView } from "./RootComposeView";

const composerReplacement = vi.hoisted(() => ({
  current: { kind: "plugin", registration: {} } as
    | { kind: "plugin"; registration: object }
    | { kind: "owner" },
}));
const bannerState = vi.hoisted(() => ({
  cliStatus: undefined as unknown,
  envProviders: [] as unknown[],
  hosts: [] as { id: string; type: string }[],
  machineProviders: [] as unknown[],
  plugins: [] as unknown[],
  serverAccess: undefined as ServerAccessStatus | undefined,
}));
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
  NewThreadPromptBox: ({
    modeConfig,
  }: {
    modeConfig: { banner?: ReactNode };
  }) => (
    <div data-testid="new-thread-prompt-box">
      <div data-testid="banner-slot">{modeConfig.banner}</div>
    </div>
  ),
}));
vi.mock("@/components/promptbox/composer-provider", () => ({
  useComposerReplacement: () => composerReplacement.current,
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
  useSystemEnvironmentProviders: () => ({
    providers: bannerState.envProviders,
  }),
}));
vi.mock("@/hooks/queries/machine-provider-queries", () => ({
  useSystemMachineProviders: () => ({
    providers: bannerState.machineProviders,
  }),
}));
vi.mock("@/hooks/queries/plugin-settings-queries", () => ({
  usePluginList: () => ({ data: { plugins: bannerState.plugins } }),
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
  useHosts: () => ({ data: bannerState.hosts }),
  selectHosts: <T,>(hosts: T[] | undefined) => hosts ?? [],
  selectPrimaryHost: <T extends { id: string }>(
    hosts: T[],
    primaryHostId: string | null,
  ) => hosts.find((host) => host.id === primaryHostId) ?? null,
}));
vi.mock("@/hooks/queries/system-queries", () => ({
  useProviderDirectory: () => ({ data: undefined }),
  useSystemProviders: () => ({ data: undefined }),
  useSystemProviderStates: () => ({ data: undefined, isPending: false }),
  useKnownProviderModelCatalogScope: () => undefined,
  useHostProviderCliStatus: () => ({ data: bannerState.cliStatus }),
  useSystemConfig: () => ({
    data: {
      primaryHostId: bannerState.hosts[0]?.id ?? null,
      generalSettings: defaultAppSettings,
      serverAccess: bannerState.serverAccess,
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

const mutateAsyncCreateThread = vi.fn();

function renderRootCompose(
  replies: readonly { text: string; label?: string }[],
) {
  const store = createStore();
  store.set(quickRepliesAtom, [...replies]);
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
    { initialEntries: ["/"] },
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <Provider store={store}>
        <RouterProvider router={router} />
      </Provider>
    </QueryClientProvider>,
  );
}

function draft() {
  return getPromptDraftAccessor({
    kind: "new-thread",
    projectId: "proj_personal",
  });
}

beforeEach(() => {
  appCommandHandlers.clear();
  window.localStorage.clear();
  resetFixedPanelTabsStateForTest();
  resetPluginSlotStoreForTest();
  composerReplacement.current = { kind: "plugin", registration: {} };
  bannerState.cliStatus = undefined;
  bannerState.envProviders = [];
  bannerState.hosts = [];
  bannerState.machineProviders = [];
  bannerState.plugins = [];
  bannerState.serverAccess = undefined;
});

afterEach(() => {
  cleanup();
  resetPluginSlotStoreForTest();
  draft().setDraft({ text: "", mentions: [], attachments: [] });
});

describe("new-thread quick replies", () => {
  it("fills an empty composer and creates no thread", async () => {
    renderRootCompose([{ text: "run the full suite", label: "tests" }]);

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Insert “tests”: run the full suite",
      }),
    );

    await waitFor(() => {
      expect(draft().getCurrent().text).toBe("run the full suite");
    });
    expect(mutateAsyncCreateThread).not.toHaveBeenCalled();
  });

  it("appends to a non-empty composer after a blank line and keeps attachments", async () => {
    const attachments = [{ path: "a.ts" }] as never;
    draft().setDraft({ text: "existing", mentions: [], attachments });
    renderRootCompose([{ text: "continue" }]);

    fireEvent.click(
      await screen.findByRole("button", { name: "Insert “continue”" }),
    );

    await waitFor(() => {
      expect(draft().getCurrent().text).toBe("existing\n\ncontinue");
    });
    expect(draft().getCurrent().attachments).toEqual(attachments);
  });

  it("replaces a whitespace-only draft", async () => {
    draft().setDraft({ text: "  \n ", mentions: [], attachments: [] });
    renderRootCompose([{ text: "continue" }]);

    fireEvent.click(
      await screen.findByRole("button", { name: "Insert “continue”" }),
    );

    await waitFor(() => {
      expect(draft().getCurrent().text).toBe("continue");
    });
  });

  it("is hidden when no composer plugin is registered", async () => {
    composerReplacement.current = { kind: "owner" };
    renderRootCompose([{ text: "continue" }]);

    await screen.findByTestId("new-thread-prompt-box");
    expect(
      screen.queryByRole("button", { name: "Insert “continue”" }),
    ).toBeNull();
  });

  it("is hidden for an empty list", async () => {
    renderRootCompose([]);

    await screen.findByTestId("new-thread-prompt-box");
    expect(screen.queryByTestId("banner-slot")?.textContent).toBe("");
  });

  describe("with the new-thread banners", () => {
    const quickReply = () =>
      screen.findByRole("button", { name: "Insert “continue”" });

    it("shows beside the provider CLI banner", async () => {
      bannerState.cliStatus = new Proxy(
        {},
        {
          get: () => ({
            displayName: "Codex",
            installed: false,
            versionUnsupported: false,
            currentVersion: null,
            minimumSupportedVersion: null,
          }),
        },
      );
      renderRootCompose([{ text: "continue" }]);

      await quickReply();
      expect(screen.getByTestId("banner-slot").textContent).toContain("Codex");
    });

    it("shows beside the machine access banner", async () => {
      bannerState.envProviders = [
        {
          id: PERSONAL_WORKSPACE_ENVIRONMENT_PROVIDER_ID,
          machineProviderId: "mp1",
          requires: {
            projectCheckout: false,
            gitRemote: false,
            projectless: true,
          },
          displayName: "Remote",
        },
      ];
      bannerState.hosts = [{ id: "host_1", type: "persistent" }];
      renderRootCompose([{ text: "continue" }]);

      await quickReply();
      expect(
        await screen.findByRole("button", { name: "Set up machine access" }),
      ).toBeTruthy();
    });

    it("shows beside the provider setup banner", async () => {
      bannerState.envProviders = [
        {
          id: PERSONAL_WORKSPACE_ENVIRONMENT_PROVIDER_ID,
          machineProviderId: "mp1",
          requires: {
            projectCheckout: false,
            gitRemote: false,
            projectless: true,
          },
          displayName: "Remote",
        },
      ];
      bannerState.machineProviders = [
        { id: "mp1", pluginId: "plugin_1", displayName: "Remote Boxes" },
      ];
      bannerState.plugins = [{ id: "plugin_1", status: "needs-configuration" }];
      bannerState.serverAccess = {
        effectiveUrl: "https://bb.example.com",
        urlSource: "setting",
        localNetwork: {
          bindHost: "127.0.0.1",
          addresses: [],
          listenerError: null,
        },
        providers: [
          {
            id: "direct",
            displayName: "Manual",
            description: "",
            pluginId: null,
            routeKind: "custom",
            availability: { status: "available" },
            urls: ["https://bb.example.com"],
          },
        ],
      };
      bannerState.hosts = [{ id: "host_1", type: "persistent" }];
      renderRootCompose([{ text: "continue" }]);

      await quickReply();
      expect(
        await screen.findByRole("button", { name: "Configure Remote Boxes" }),
      ).toBeTruthy();
    });
  });
});
