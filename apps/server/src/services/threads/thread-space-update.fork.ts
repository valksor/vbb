import {
  getEnvironment,
  getProject,
  getSpaceById,
  listSpaceProjectIds,
  listThreadFamily,
  type SpaceRow,
} from "@bb/db";
import { PERSONAL_PROJECT_ID, type Thread } from "@bb/domain";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";

export function requireSpaceForThread(
  deps: Pick<AppDeps, "db">,
  spaceId: string,
): void {
  if (!getSpaceById(deps.db, spaceId)) {
    throw new ApiError(404, "space_not_found", "Space not found");
  }
}

function spaceChangeRefusal(spaceId: string | null): string {
  return spaceId === null
    ? "A thread without a project works in its Space directory and cannot leave its Space"
    : "A thread without a project works in its Space directory and cannot move to another Space";
}

export function archivedSpaceRefusal(space: Pick<SpaceRow, "name">): string {
  return `Space ${space.name} is archived. Unarchive it in Settings → Valksor → Spaces.`;
}

export function allowedProjectsRefusal(
  deps: Pick<AppDeps, "db">,
  space: Pick<SpaceRow, "name">,
  projectId: string,
  allowedProjectIds: string[],
): string {
  const nameOf = (id: string) => getProject(deps.db, id)?.name ?? id;
  return `Project ${nameOf(projectId)} is not allowed in Space ${space.name}. Allowed projects: ${allowedProjectIds.map(nameOf).join(", ")}.`;
}

function assertSpaceAcceptsMove(
  deps: Pick<AppDeps, "db">,
  thread: Pick<Thread, "id" | "projectId">,
  spaceId: string,
  requestedThreadId: string,
): void {
  const space = getSpaceById(deps.db, spaceId);
  if (space === null) {
    return;
  }
  const allowed = listSpaceProjectIds(deps.db, [spaceId]).get(spaceId) ?? [];
  const message =
    space.archivedAt !== null
      ? archivedSpaceRefusal(space)
      : allowed.length > 0 &&
          thread.projectId !== PERSONAL_PROJECT_ID &&
          !allowed.includes(thread.projectId)
        ? allowedProjectsRefusal(deps, space, thread.projectId, allowed)
        : null;
  if (message !== null) {
    throw new ApiError(
      400,
      space.archivedAt !== null ? "space_archived" : "invalid_request",
      thread.id === requestedThreadId
        ? message
        : `${message} (child thread ${thread.id})`,
    );
  }
}

export function assertThreadSpaceUpdateAllowed(
  deps: Pick<AppDeps, "db">,
  thread: Pick<Thread, "environmentId" | "id" | "projectId" | "spaceId">,
  spaceId: string | null,
  requestedThreadId: string = thread.id,
): void {
  if (spaceId !== null) {
    requireSpaceForThread(deps, spaceId);
  }
  if (spaceId !== null && spaceId !== thread.spaceId) {
    assertSpaceAcceptsMove(deps, thread, spaceId, requestedThreadId);
  }
  if (spaceId === thread.spaceId || thread.projectId !== PERSONAL_PROJECT_ID) {
    return;
  }
  const environment =
    thread.environmentId === null
      ? null
      : getEnvironment(deps.db, thread.environmentId);
  if (environment?.environmentProviderId === "space-workspace") {
    const message = spaceChangeRefusal(spaceId);
    throw new ApiError(
      400,
      "invalid_request",
      thread.id === requestedThreadId
        ? message
        : `${message} (child thread ${thread.id})`,
    );
  }
}

export function assertThreadFamilySpaceUpdateAllowed(
  deps: Pick<AppDeps, "db">,
  thread: Pick<Thread, "environmentId" | "id" | "projectId" | "spaceId">,
  spaceId: string | null,
  reparents: boolean,
): void {
  if (reparents) {
    throw new ApiError(
      400,
      "invalid_request",
      "Change a thread's Space and its parent in separate requests",
    );
  }
  assertThreadSpaceUpdateAllowed(deps, thread, spaceId);
  if (spaceId === thread.spaceId) {
    return;
  }
  for (const member of listThreadFamily(deps.db, thread.id)) {
    if (member.id !== thread.id) {
      assertThreadSpaceUpdateAllowed(deps, member, spaceId, thread.id);
    }
  }
}
