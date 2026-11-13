import { getEnvironment, getSpaceById, listThreadFamily } from "@bb/db";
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

export function assertThreadSpaceUpdateAllowed(
  deps: Pick<AppDeps, "db">,
  thread: Pick<Thread, "environmentId" | "id" | "projectId" | "spaceId">,
  spaceId: string | null,
  requestedThreadId: string = thread.id,
): void {
  if (spaceId !== null) {
    requireSpaceForThread(deps, spaceId);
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
