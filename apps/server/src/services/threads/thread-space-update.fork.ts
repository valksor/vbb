import { getEnvironment, getSpaceById } from "@bb/db";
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

export function assertThreadSpaceUpdateAllowed(
  deps: Pick<AppDeps, "db">,
  thread: Pick<Thread, "environmentId" | "projectId" | "spaceId">,
  spaceId: string | null,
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
    throw new ApiError(
      400,
      "invalid_request",
      "A thread without a project works in its Space directory and cannot move to another Space",
    );
  }
}
