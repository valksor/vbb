import { useQuery } from "@tanstack/react-query";
import {
  experimental_THREAD_ACTION_GROUPS as GROUPS,
  type PluginThreadAction,
  type PluginThreadActionItemInput,
  type PluginThreadActionRegistration,
} from "@get-bb/plugin-sdk";
import { PERSONAL_PROJECT_ID } from "@bb/domain";
import type { SidebarBootstrapResponse, Space } from "@bb/server-contract";
import { listSidebarNavigationThreads } from "@/hooks/cache-owners/query-cache";
import { sidebarNavigationThreadSelectionQueryOptions } from "@/hooks/queries/sidebar-navigation-query";
import { showMutationErrorToast } from "@/lib/mutation-errors";

export interface SpaceActionData {
  spaces: readonly Space[];
  threadSpaceIds: Readonly<Record<string, string | null>>;
  projectNames: Readonly<Record<string, string>>;
}

const NO_SPACE_ID = "";
const NO_SPACE_LABEL = "No Space";
const PERSONAL_THREAD_LOCKED_REASON =
  "A thread without a project works in its Space directory and cannot leave its Space";
const EMPTY_DATA: SpaceActionData = {
  spaces: [],
  threadSpaceIds: {},
  projectNames: {},
};

function selectSpaceActionData(
  navigation: SidebarBootstrapResponse,
): SpaceActionData {
  return {
    spaces: [...navigation.spaces].sort(
      (left, right) =>
        left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
    ),
    threadSpaceIds: Object.fromEntries(
      listSidebarNavigationThreads(navigation).map((thread) => [
        thread.id,
        thread.spaceId,
      ]),
    ),
    projectNames: Object.fromEntries(
      navigation.projects.map((project) => [project.id, project.name]),
    ),
  };
}

export function useSpaceActionData(): SpaceActionData {
  const { data } = useQuery(
    sidebarNavigationThreadSelectionQueryOptions(selectSpaceActionData),
  );
  return data ?? EMPTY_DATA;
}

function isProjectAllowed(space: Space, projectId: string): boolean {
  return (
    space.projectIds.length === 0 ||
    projectId === PERSONAL_PROJECT_ID ||
    space.projectIds.includes(projectId)
  );
}

export function spaceThreadAction({
  thread,
  data,
  sdk,
}: PluginThreadActionItemInput<SpaceActionData>): PluginThreadAction | null {
  const activeSpaces = data.spaces.filter(
    (space) => space.archivedAt === null,
  );
  const known = Object.hasOwn(data.threadSpaceIds, thread.id);
  const currentSpaceId = known ? (data.threadSpaceIds[thread.id] ?? null) : null;
  if (activeSpaces.length === 0 && currentSpaceId === null) return null;
  const currentSpace =
    currentSpaceId === null
      ? undefined
      : data.spaces.find((space) => space.id === currentSpaceId);
  const detail = !known
    ? undefined
    : currentSpaceId === null
      ? NO_SPACE_LABEL
      : currentSpace?.name;

  if (
    thread.projectId === PERSONAL_PROJECT_ID &&
    currentSpace !== undefined &&
    thread.environment?.path === currentSpace.directory
  ) {
    return {
      label: "Move to Space",
      detail: PERSONAL_THREAD_LOCKED_REASON,
      icon: "Layers",
      disabled: true,
      run: () => undefined,
    };
  }

  const blocked = activeSpaces.filter(
    (space) => !isProjectAllowed(space, thread.projectId),
  );
  const projectName = data.projectNames[thread.projectId] ?? thread.projectId;
  return {
    label: "Move to Space",
    ...(detail === undefined ? {} : { detail }),
    icon: "Layers",
    choices: {
      ...(blocked.length === 0
        ? {}
        : {
            hint: blocked
              .map(
                (space) =>
                  `Project ${projectName} is not allowed in ${space.name}.`,
              )
              .join(" "),
          }),
      items: [
        {
          id: NO_SPACE_ID,
          label: NO_SPACE_LABEL,
          selected: known && currentSpaceId === null,
        },
        ...activeSpaces.map((space) => ({
          id: space.id,
          label: space.name,
          selected: known && space.id === currentSpaceId,
          disabled: blocked.includes(space),
        })),
      ],
    },
    run: async ({ value }) => {
      if (value === undefined) return;
      try {
        await sdk.threads.update({
          threadId: thread.id,
          spaceId: value === NO_SPACE_ID ? null : value,
        });
      } catch (error) {
        showMutationErrorToast({
          error,
          fallbackMessage: "Failed to move the thread.",
        });
      }
    },
  };
}

export const SPACE_THREAD_ACTION: PluginThreadActionRegistration<SpaceActionData> =
  {
    id: "space",
    group: GROUPS.organize,
    order: 30,
    title: "Move to Space",
    icon: "Layers",
    useData: useSpaceActionData,
    item: spaceThreadAction,
  };
