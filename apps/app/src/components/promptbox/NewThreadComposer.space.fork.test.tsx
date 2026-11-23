// @vitest-environment jsdom

import { useState, type ReactNode } from "react";
import { Provider } from "jotai";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  defaultAppSettings,
  defaultExperiments,
  PERSONAL_PROJECT_ID,
} from "@bb/domain";
import {
  act,
  cleanup,
  fireEvent,
  render as renderWithoutQueryClient,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Space,
  SystemEnvironmentProvider,
  SystemMachineProvider,
} from "@bb/server-contract";
import {
  NewThreadComposer,
  type NewThreadComposerSeed,
  type NewThreadComposerSubmission,
} from "@/components/promptbox/NewThreadComposer";
import {
  applySpaceEnvironmentValue,
  filterSpaceEnvironmentProviders,
  SPACE_WORKSPACE_ENVIRONMENT_PROVIDER_ID,
  SpaceSelector,
  sortSpacesByName,
} from "@/components/promptbox/NewThreadComposer.space.fork";
import { encodeProviderValue } from "@/components/pickers/environment-picker-value";
import { setComposerSelectionSettleTimeoutForTest } from "@/components/promptbox/composer-selection-settle";
import { resetPluginSlotStoreForTest } from "@/lib/plugin-slots";
import { getPromptDraftAccessor } from "@/hooks/usePromptDraftStorage";
import { makeProjectWithThreadsResponse } from "@/test/fixtures/projects";

function render(element: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderWithoutQueryClient(element, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
}

const mocks = vi.hoisted(() => ({
  promptBoxProps: [] as Array<Record<string, any>>,
  copyAttachments: vi.fn(),
  uploadAttachment: vi.fn(),
  environmentProviders: [] as unknown[],
  machineProviders: [] as SystemMachineProvider[],
  defaultProviderId: null as string | null,
  projectDefaultsQuery: { data: undefined } as Record<string, unknown>,
  extraProjects: [] as Array<Record<string, unknown>>,
  spaces: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/components/promptbox/NewThreadPromptBox", () => ({
  NewThreadPromptBox: (props: Record<string, any>) => {
    mocks.promptBoxProps.push(props);
    return (
      <div data-testid="new-thread-prompt-box">
        {props.modeConfig?.spaceControl ?? null}
        {props.modeConfig?.environmentProviderInputsSlot ?? null}
      </div>
    );
  },
}));

vi.mock("@/hooks/queries/environment-provider-queries", () => ({
  useSystemEnvironmentProviders: () => ({
    providers: mocks.environmentProviders,
  }),
}));

vi.mock("@/hooks/queries/machine-provider-queries", () => ({
  useSystemMachineProviders: () => ({ providers: mocks.machineProviders }),
}));

vi.mock("@/hooks/queries/plugin-settings-queries", () => ({
  usePluginList: () => ({ data: { plugins: [] } }),
}));

vi.mock("@/lib/sdk", () => ({
  sdk: {
    projects: { attachments: { copy: mocks.copyAttachments } },
    system: {
      experimental_recordTelemetryEvent: vi
        .fn()
        .mockRejectedValue(new Error("Telemetry unavailable")),
    },
  },
}));

const PROJECT = makeProjectWithThreadsResponse({
  id: "proj_1",
  name: "Project One",
  defaultExecutionOptions: {
    providerId: "codex",
    model: "gpt-5.6",
    serviceTier: "default",
    reasoningLevel: "medium",
    permissionMode: "auto",
  },
  sources: [
    {
      id: "src_1",
      projectId: "proj_1",
      type: "local_path",
      hostId: "host_1",
      path: "/repo",
      isDefault: true,
      createdAt: 0,
      updatedAt: 0,
    },
  ],
});

const OTHER_PROJECT = makeProjectWithThreadsResponse({
  ...PROJECT,
  id: "proj_2",
  name: "Project Two",
  sources: [{ ...PROJECT.sources[0], id: "src_2", projectId: "proj_2" }],
});

vi.mock("@/hooks/queries/sidebar-navigation-query", () => ({
  useSidebarNavigation: () => ({
    data: {
      sections: [],
      spaces: mocks.spaces,
      projects: [PROJECT, OTHER_PROJECT, ...mocks.extraProjects],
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
  useHosts: () => ({ data: [{ id: "host_1", name: "Machine" }] }),
  selectHosts: <T,>(hosts: T[] | undefined) => hosts ?? [],
  selectPrimaryHost: (
    hosts: Array<{ id: string }> | undefined,
    primaryHostId: string | null,
  ) => hosts?.find((host) => host.id === primaryHostId) ?? hosts?.[0] ?? null,
}));

vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemProviders: () => ({ data: undefined }),
  useSystemProviderStates: () => ({ data: undefined, isPending: false }),
  useKnownProviderModelCatalogScope: () => undefined,
  useHostProviderCliStatus: () => ({ data: undefined }),
  useSystemConfig: () => ({
    data: {
      primaryHostId: "host_1",
      generalSettings: {
        ...defaultAppSettings,
        defaultProviderId: mocks.defaultProviderId,
      },
      experiments: defaultExperiments,
      serverAccess: {
        providers: [],
        defaultProviderId: null,
        effectiveUrl: null,
        urlSource: null,
      },
    },
  }),
  useSystemExecutionOptions: () => ({
    data: {
      permissionCeiling: undefined,
      providers: [
        {
          id: "codex",
          displayName: "Codex",
          logoUrl: null,
          capabilities: {
            supportsServiceTier: false,
            permissionModes: ["auto", "accept-edits", "full"],
          },
          composerActions: [],
        },
        {
          id: "claude-code",
          displayName: "Claude Code",
          logoUrl: null,
          capabilities: {
            supportsServiceTier: false,
            permissionModes: ["auto", "accept-edits", "full"],
          },
          composerActions: [],
        },
      ],
      models: [
        {
          model: "gpt-5.6",
          displayName: "GPT-5.6",
          isDefault: true,
          sessionOptions: undefined,
          reasoningDiscovery: "known" as const,
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
          ],
        },
      ],
      selectedOnlyModels: [],
      modelLoadError: null,
    },
    isLoading: false,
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
    data: {
      branches: ["main"],
      branchesTruncated: false,
      checkout: { kind: "branch", branchName: "main" },
      defaultBranch: "main",
      defaultBranchRelation: null,
      hasUncommittedChanges: false,
      operation: { kind: "none" },
      originDefaultBranch: null,
      remoteBranches: [],
      remoteBranchesTruncated: false,
      selectedBranch: null,
      defaultWorktreeBaseBranch: null,
    },
    isLoading: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/hooks/queries/project-default-execution-options-query", () => ({
  useProjectDefaultExecutionOptions: () => mocks.projectDefaultsQuery,
}));

vi.mock("@/hooks/mutations/project-mutations", () => ({
  useUploadPromptAttachment: () => ({
    mutateAsync: mocks.uploadAttachment,
    isPending: false,
  }),
}));

vi.mock("@/hooks/usePromptMentions", async () =>
  (await import("@/test/fixtures/composer-search")).fakePromptMentionsModule(),
);

vi.mock("@/hooks/useCommandSuggestions", async () =>
  (
    await import("@/test/fixtures/composer-search")
  ).fakeCommandSuggestionsModule(),
);

vi.mock("@/hooks/useQuickCreateProject", () => ({
  useQuickCreateProjectController: () => ({
    hostId: null,
    hostName: null,
    hosts: [],
    isAvailable: false,
    isCreating: false,
    openCreateDialog: vi.fn(),
    platform: null,
    projectPathDialog: {
      isOpen: false,
      onOpenChange: vi.fn(),
      target: null,
    },
    submitProjectPath: vi.fn(),
  }),
}));

vi.mock("@/components/dialogs/ProjectMachineSetupDialog", () => ({
  ProjectMachineSetupDialog: () => null,
}));

const SPACE_A_ID = "spc_aaaaaaaaaa";
const SPACE_B_ID = "spc_bbbbbbbbbb";

function makeSpace(id: string, name: string): Space {
  return {
    id,
    name,
    brief: "",
    briefUpdatedBy: null,
    directory: `/data/spaces/${id}`,
    directoryRoot: null,
    directoryLocked: false,
    projectIds: [],
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

const PERSONAL_WORKSPACE_PROVIDER: SystemEnvironmentProvider = {
  machineProviderId: null,
  id: "personal-workspace",
  displayName: "Personal workspace",
  description: "Prepare a workspace for this thread.",
  icon: "Folder",
  logoUrl: null,
  pluginId: "environment-personal-workspace",
  acceptsEmptyInputs: true,
  machineAvailability: {},
  availability: null,
  requires: {
    projectCheckout: false,
    gitCheckout: false,
    gitRemote: false,
    projectless: true,
  },
  inputs: null,
};

const PROJECT_CHECKOUT_PROVIDER: SystemEnvironmentProvider = {
  machineProviderId: null,
  id: "project-checkout",
  displayName: "Project checkout",
  description: "Prepare a workspace for this thread.",
  icon: "Laptop",
  logoUrl: null,
  pluginId: "environment-project-checkout",
  acceptsEmptyInputs: true,
  machineAvailability: {},
  availability: null,
  requires: {
    projectCheckout: true,
    gitCheckout: false,
    gitRemote: false,
    projectless: false,
  },
  inputs: null,
};

const SPACE_WORKSPACE_PROVIDER: SystemEnvironmentProvider = {
  machineProviderId: null,
  id: SPACE_WORKSPACE_ENVIRONMENT_PROVIDER_ID,
  displayName: "Space directory",
  description: "Work in the shared directory of the thread's Space.",
  icon: "Folder",
  logoUrl: null,
  pluginId: "bb--environment-space-workspace",
  acceptsEmptyInputs: false,
  machineAvailability: {},
  availability: null,
  requires: {
    projectCheckout: false,
    gitCheckout: false,
    gitRemote: false,
    projectless: true,
  },
  inputs: {
    type: "object",
    properties: { spaceId: { type: "string" } },
    required: ["spaceId"],
  },
};

const SEED: NewThreadComposerSeed = {
  providerId: "codex",
  model: "gpt-5.6",
  reasoningLevel: "medium",
  permissionMode: "auto",
};

function latestPromptBoxProps(): Record<string, any> {
  const props = mocks.promptBoxProps.at(-1);
  expect(props).toBeDefined();
  return props as Record<string, any>;
}

function SpaceComposer({
  initialProjectId,
  initialSpaceId,
  withSpaceProp = true,
  onSubmit,
}: {
  initialProjectId: string;
  initialSpaceId: string | null;
  withSpaceProp?: boolean;
  onSubmit: (request: NewThreadComposerSubmission) => void;
}) {
  const [projectId, setProjectId] = useState(initialProjectId);
  const [spaceId, setSpaceId] = useState<string | null>(initialSpaceId);
  return (
    <NewThreadComposer
      projectId={projectId}
      onProjectChange={setProjectId}
      draftStorage={{ kind: "new-thread", projectId }}
      selectionScope="new-thread"
      seed={SEED}
      space={
        withSpaceProp ? { value: spaceId, onChange: setSpaceId } : undefined
      }
      onSubmit={onSubmit}
    >
      {(composer) =>
        composer.renderPromptBox({
          mentionMenuPlacement: "bottom",
          allowNoProject: true,
        })
      }
    </NewThreadComposer>
  );
}

function renderComposer(props: {
  initialProjectId: string;
  initialSpaceId?: string | null;
  withSpaceProp?: boolean;
}): NewThreadComposerSubmission[] {
  const submitted: NewThreadComposerSubmission[] = [];
  render(
    <Provider>
      <MemoryRouter>
        <SpaceComposer
          initialProjectId={props.initialProjectId}
          initialSpaceId={props.initialSpaceId ?? null}
          withSpaceProp={props.withSpaceProp}
          onSubmit={(request) => {
            submitted.push(request);
          }}
        />
      </MemoryRouter>
    </Provider>,
  );
  return submitted;
}

async function submitPrompt(text = "work on it"): Promise<void> {
  await waitFor(() => {
    expect(latestPromptBoxProps()).toBeDefined();
  });
  await act(async () => {
    const draft = latestPromptBoxProps().draft;
    draft.setDraft({ ...draft.getCurrent(), text, mentions: [] });
  });
  await waitFor(() => {
    expect(latestPromptBoxProps().disabledReason ?? "ready").toBe("ready");
  });
  await act(async () => {
    await Promise.resolve(latestPromptBoxProps().onSubmit());
  });
}

beforeEach(() => {
  mocks.promptBoxProps.length = 0;
  mocks.copyAttachments.mockReset();
  mocks.uploadAttachment.mockReset();
  mocks.environmentProviders = [
    PERSONAL_WORKSPACE_PROVIDER,
    SPACE_WORKSPACE_PROVIDER,
    PROJECT_CHECKOUT_PROVIDER,
  ];
  mocks.machineProviders = [];
  mocks.defaultProviderId = null;
  mocks.projectDefaultsQuery = { data: undefined };
  mocks.extraProjects = [];
  mocks.spaces = [
    makeSpace(SPACE_B_ID, "Beta"),
    makeSpace(SPACE_A_ID, "Alpha"),
  ];
  resetPluginSlotStoreForTest();
  window.localStorage.clear();
  window.sessionStorage.clear();
  for (const projectId of ["proj_1", PERSONAL_PROJECT_ID]) {
    getPromptDraftAccessor({ kind: "new-thread", projectId }).setDraft({
      text: "",
      mentions: [],
      attachments: [],
    });
  }
});

afterEach(() => {
  cleanup();
  setComposerSelectionSettleTimeoutForTest(null);
  vi.restoreAllMocks();
});

describe("NewThreadComposer Space picker", () => {
  it("hides the picker when there are no Spaces", async () => {
    mocks.spaces = [];
    renderComposer({ initialProjectId: PERSONAL_PROJECT_ID });
    await waitFor(() => {
      expect(mocks.promptBoxProps.length).toBeGreaterThan(0);
    });
    expect(latestPromptBoxProps().modeConfig.spaceControl).toBeNull();
  });

  it("shows the picker when Spaces exist", async () => {
    renderComposer({ initialProjectId: PERSONAL_PROJECT_ID });
    await waitFor(() => {
      expect(latestPromptBoxProps().modeConfig.spaceControl).not.toBeNull();
    });
  });

  it("hides the picker when every Space is archived", async () => {
    mocks.spaces = [
      { ...makeSpace(SPACE_A_ID, "Alpha"), archivedAt: 5 },
      { ...makeSpace(SPACE_B_ID, "Beta"), archivedAt: 6 },
    ];
    renderComposer({ initialProjectId: PERSONAL_PROJECT_ID });
    await waitFor(() => {
      expect(mocks.promptBoxProps.length).toBeGreaterThan(0);
    });
    expect(latestPromptBoxProps().modeConfig.spaceControl).toBeNull();
  });

  it("lists only non-archived Spaces in the picker", async () => {
    mocks.spaces = [
      { ...makeSpace(SPACE_B_ID, "Beta"), archivedAt: 5 },
      makeSpace(SPACE_A_ID, "Alpha"),
    ];
    renderComposer({ initialProjectId: PERSONAL_PROJECT_ID });
    await waitFor(() => {
      expect(latestPromptBoxProps().modeConfig.spaceControl).not.toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "Space: No Space" }));
    await waitFor(() => {
      expect(screen.getByRole("option", { name: "Alpha" })).toBeTruthy();
    });
    expect(screen.queryByRole("option", { name: "Beta" })).toBeNull();
  });

  it("treats a selected Space that was archived as No Space", async () => {
    mocks.spaces = [{ ...makeSpace(SPACE_A_ID, "Alpha"), archivedAt: 5 }];
    const submitted = renderComposer({
      initialProjectId: PERSONAL_PROJECT_ID,
      initialSpaceId: SPACE_A_ID,
    });
    await submitPrompt();
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).not.toHaveProperty("spaceId");
  });

  it("shows no picker for a composer that does not pass a Space", async () => {
    renderComposer({
      initialProjectId: PERSONAL_PROJECT_ID,
      withSpaceProp: false,
    });
    await waitFor(() => {
      expect(mocks.promptBoxProps.length).toBeGreaterThan(0);
    });
    expect(latestPromptBoxProps().modeConfig.spaceControl).toBeNull();
  });
});

describe("NewThreadComposer Space submission", () => {
  it("runs a project-less Space thread in the Space directory", async () => {
    const submitted = renderComposer({
      initialProjectId: PERSONAL_PROJECT_ID,
      initialSpaceId: SPACE_A_ID,
    });
    await submitPrompt();
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({
      projectId: PERSONAL_PROJECT_ID,
      spaceId: SPACE_A_ID,
      environment: {
        type: "provider",
        environmentProviderId: "space-workspace",
        machine: { type: "existing", hostId: "host_1" },
        inputs: { spaceId: SPACE_A_ID },
      },
    });
  });

  it("locks the environment picker to the Space directory", async () => {
    renderComposer({
      initialProjectId: PERSONAL_PROJECT_ID,
      initialSpaceId: SPACE_A_ID,
    });
    await waitFor(() => {
      expect(latestPromptBoxProps().modeConfig.environment.value).toBe(
        encodeProviderValue("space-workspace"),
      );
    });
    const environment = latestPromptBoxProps().modeConfig.environment;
    expect(environment.disabled).toBe(true);
    expect(
      environment.providers.map((provider: { id: string }) => provider.id),
    ).toContain("space-workspace");
  });

  it("keeps the project selection and unlocks the environment when the Space changes", async () => {
    renderComposer({ initialProjectId: PERSONAL_PROJECT_ID });
    await waitFor(() => {
      expect(latestPromptBoxProps().modeConfig.spaceControl).not.toBeNull();
    });
    expect(latestPromptBoxProps().project.value).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Space: No Space" }));
    fireEvent.click(screen.getByRole("option", { name: "Alpha" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Space: Alpha" })).toBeTruthy();
    });
    expect(latestPromptBoxProps().project.value).toBeNull();
    await waitFor(() => {
      expect(latestPromptBoxProps().modeConfig.environment.disabled).toBe(true);
    });
    fireEvent.click(screen.getByRole("button", { name: "Space: Alpha" }));
    fireEvent.click(screen.getByRole("option", { name: "No Space" }));
    await waitFor(() => {
      expect(
        latestPromptBoxProps().modeConfig.environment.disabled,
      ).toBeFalsy();
    });
    expect(latestPromptBoxProps().project.value).toBeNull();
  });

  it("sends the Space with the normal environment when a project is selected", async () => {
    const withoutSpace = renderComposer({ initialProjectId: "proj_1" });
    await submitPrompt();
    expect(withoutSpace).toHaveLength(1);
    cleanup();
    mocks.promptBoxProps.length = 0;

    const withSpace = renderComposer({
      initialProjectId: "proj_1",
      initialSpaceId: SPACE_A_ID,
    });
    await submitPrompt();
    expect(withSpace).toHaveLength(1);
    expect(withSpace[0]).toMatchObject({
      projectId: "proj_1",
      spaceId: SPACE_A_ID,
    });
    expect(withSpace[0]?.environment).toEqual(withoutSpace[0]?.environment);
    expect(withSpace[0]?.environment).not.toMatchObject({
      environmentProviderId: "space-workspace",
    });
    expect(latestPromptBoxProps().modeConfig.environment.disabled).toBeFalsy();
  });

  it("sends no Space and the personal workspace for No Space", async () => {
    const submitted = renderComposer({
      initialProjectId: PERSONAL_PROJECT_ID,
      initialSpaceId: null,
    });
    await submitPrompt();
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).not.toHaveProperty("spaceId");
    expect(submitted[0]?.environment).toMatchObject({
      type: "provider",
      environmentProviderId: "personal-workspace",
      inputs: null,
    });
    const providers = latestPromptBoxProps().modeConfig.environment.providers;
    expect(providers.map((provider: { id: string }) => provider.id)).toEqual([
      "personal-workspace",
    ]);
  });

  it("treats a Space that no longer exists as No Space", async () => {
    const submitted = renderComposer({
      initialProjectId: PERSONAL_PROJECT_ID,
      initialSpaceId: "spc_deleteddel",
    });
    await submitPrompt();
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).not.toHaveProperty("spaceId");
    expect(submitted[0]?.environment).toMatchObject({
      environmentProviderId: "personal-workspace",
    });
  });

  it("falls back to the personal workspace when the Space directory provider is not registered", async () => {
    mocks.environmentProviders = [
      PERSONAL_WORKSPACE_PROVIDER,
      PROJECT_CHECKOUT_PROVIDER,
    ];
    const submitted = renderComposer({
      initialProjectId: PERSONAL_PROJECT_ID,
      initialSpaceId: SPACE_A_ID,
    });
    await submitPrompt();
    expect(submitted[0]).toMatchObject({
      spaceId: SPACE_A_ID,
      environment: { environmentProviderId: "personal-workspace" },
    });
    expect(latestPromptBoxProps().modeConfig.environment.disabled).toBeFalsy();
  });
});

describe("SpaceSelector", () => {
  const spaces = sortSpacesByName([
    makeSpace(SPACE_B_ID, "Beta"),
    makeSpace(SPACE_A_ID, "Alpha"),
  ]);

  function Picker({ initial }: { initial: string | null }) {
    const [value, setValue] = useState<string | null>(initial);
    return <SpaceSelector spaces={spaces} value={value} onChange={setValue} />;
  }

  it("labels the trigger No Space or the Space name", () => {
    render(<Picker initial={null} />);
    expect(
      screen.getByRole("button", { name: "Space: No Space" }),
    ).toBeTruthy();
    cleanup();
    render(<Picker initial={SPACE_B_ID} />);
    expect(screen.getByRole("button", { name: "Space: Beta" })).toBeTruthy();
  });

  it("lists No Space first, then the Spaces by name, and selects one", () => {
    render(<Picker initial={null} />);
    fireEvent.click(screen.getByRole("button", { name: "Space: No Space" }));
    expect(
      screen.getAllByRole("option").map((option) => option.textContent),
    ).toEqual(["No Space", "Alpha", "Beta"]);
    fireEvent.click(screen.getByRole("option", { name: "Beta" }));
    expect(screen.getByRole("button", { name: "Space: Beta" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Space: Beta" }));
    fireEvent.click(screen.getByRole("option", { name: "No Space" }));
    expect(
      screen.getByRole("button", { name: "Space: No Space" }),
    ).toBeTruthy();
  });
});

describe("Space environment helpers", () => {
  it("only offers the Space directory provider while it is forced", () => {
    const providers = [PERSONAL_WORKSPACE_PROVIDER, SPACE_WORKSPACE_PROVIDER];
    expect(
      filterSpaceEnvironmentProviders(providers, false)?.map((p) => p.id),
    ).toEqual(["personal-workspace"]);
    expect(
      filterSpaceEnvironmentProviders(providers, true)?.map((p) => p.id),
    ).toEqual(["personal-workspace", "space-workspace"]);
    expect(filterSpaceEnvironmentProviders(undefined, true)).toBeUndefined();
  });

  it("replaces a resolved environment value only when forced and not empty", () => {
    expect(
      applySpaceEnvironmentValue("provider:personal-workspace", true),
    ).toBe(encodeProviderValue("space-workspace"));
    expect(
      applySpaceEnvironmentValue("provider:personal-workspace", false),
    ).toBe("provider:personal-workspace");
    expect(applySpaceEnvironmentValue("", true)).toBe("");
  });
});
