import {
  getSpaceById,
  getThread,
  listSpaceProjectIds,
} from "@bb/db";
import {
  PERSONAL_PROJECT_ID,
  type Thread,
  type ThreadWorktreePromotion,
} from "@bb/domain";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "../environments/environment-provider-ids.js";
import type {
  CreateThreadEnvironment,
  ResolvedCreateThreadEnvironment,
} from "./thread-default-policy.js";
import { resolveCreateThreadWorktreePromotion } from "./thread-default-policy.fork.js";
import {
  allowedProjectsRefusal,
  archivedSpaceRefusal,
} from "./thread-space-update.fork.js";

const SPACE_WORKSPACE_PROVIDER_ID = "space-workspace";

function environmentSpaceId(
  environment: ResolvedCreateThreadEnvironment,
): unknown {
  if (
    environment.type !== "provider" ||
    environment.environmentProviderId !== SPACE_WORKSPACE_PROVIDER_ID
  ) {
    return undefined;
  }
  const inputs = environment.inputs;
  if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs)) {
    return null;
  }
  return inputs.spaceId ?? null;
}

interface InheritedSpace {
  relativeProjectId: string | null;
  spaceId: string | null;
}

function inheritedSpace(
  deps: Pick<AppDeps, "db">,
  args: {
    parentThreadId: string | null;
    requestedSpaceId: string | undefined;
    sourceThread: Pick<Thread, "projectId" | "spaceId"> | null;
  },
): InheritedSpace {
  if (args.requestedSpaceId !== undefined) {
    return { relativeProjectId: null, spaceId: args.requestedSpaceId };
  }
  const parent =
    args.parentThreadId === null ? null : getThread(deps.db, args.parentThreadId);
  if (parent?.spaceId != null) {
    return { relativeProjectId: parent.projectId, spaceId: parent.spaceId };
  }
  return {
    relativeProjectId: args.sourceThread?.projectId ?? null,
    spaceId: args.sourceThread?.spaceId ?? null,
  };
}

function assertClientSentNoDirectoryRoot(
  requestedEnvironment: CreateThreadEnvironment,
): void {
  if (
    requestedEnvironment.type === "provider" &&
    requestedEnvironment.environmentProviderId === SPACE_WORKSPACE_PROVIDER_ID &&
    requestedEnvironment.inputs !== null &&
    typeof requestedEnvironment.inputs === "object" &&
    !Array.isArray(requestedEnvironment.inputs) &&
    "directoryRoot" in requestedEnvironment.inputs
  ) {
    throw new ApiError(
      400,
      "invalid_request",
      "directoryRoot is set by the server from the Space. Do not send it.",
    );
  }
}

function withSpaceDirectoryRoot(
  deps: Pick<AppDeps, "db">,
  environment: ResolvedCreateThreadEnvironment,
): ResolvedCreateThreadEnvironment {
  const spaceId = environmentSpaceId(environment);
  if (
    environment.type !== "provider" ||
    typeof spaceId !== "string" ||
    Object.keys(environment.inputs as object).some(
      (key) => key !== "spaceId" && key !== "directoryRoot",
    )
  ) {
    return environment;
  }
  return {
    ...environment,
    inputs: {
      spaceId,
      directoryRoot: getSpaceById(deps.db, spaceId)?.directoryRoot ?? null,
    },
  };
}

export function resolveSpaceDefaultEnvironment(
  deps: Pick<AppDeps, "db">,
  args: {
    environment: ResolvedCreateThreadEnvironment;
    parentThread: { id: string } | null;
    projectId: string;
    requestedEnvironment: CreateThreadEnvironment;
    requestedSpaceId: string | undefined;
    sourceThread: Pick<Thread, "projectId" | "spaceId"> | null;
  },
): ResolvedCreateThreadEnvironment {
  assertClientSentNoDirectoryRoot(args.requestedEnvironment);
  if (
    args.projectId !== PERSONAL_PROJECT_ID ||
    args.requestedEnvironment.type !== "project-default" ||
    args.environment.type !== "provider" ||
    args.environment.environmentProviderId !==
      DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace
  ) {
    return withSpaceDirectoryRoot(deps, args.environment);
  }
  const { spaceId } = inheritedSpace(deps, {
    parentThreadId: args.parentThread?.id ?? null,
    requestedSpaceId: args.requestedSpaceId,
    sourceThread: args.sourceThread,
  });
  if (spaceId === null) {
    return args.environment;
  }
  return withSpaceDirectoryRoot(deps, {
    ...args.environment,
    environmentProviderId: SPACE_WORKSPACE_PROVIDER_ID,
    inputs: { spaceId },
  });
}

function assertSpaceAcceptsThread(
  deps: Pick<AppDeps, "db">,
  args: {
    projectId: string;
    requestedSpaceId: string | undefined;
    space: NonNullable<ReturnType<typeof getSpaceById>>;
    relativeProjectId: string | null;
  },
): void {
  if (args.requestedSpaceId !== undefined && args.space.archivedAt !== null) {
    throw new ApiError(
      400,
      "space_archived",
      archivedSpaceRefusal(args.space),
    );
  }
  const allowed = listSpaceProjectIds(deps.db, [args.space.id]).get(
    args.space.id,
  );
  if (
    allowed === undefined ||
    args.projectId === PERSONAL_PROJECT_ID ||
    allowed.includes(args.projectId) ||
    (args.requestedSpaceId === undefined &&
      args.relativeProjectId === args.projectId)
  ) {
    return;
  }
  throw new ApiError(
    400,
    "invalid_request",
    allowedProjectsRefusal(deps, args.space, args.projectId, allowed),
  );
}

function resolveCreateSpaceId(
  deps: Pick<AppDeps, "db">,
  args: {
    environment: ResolvedCreateThreadEnvironment;
    parentThreadId: string | null;
    projectId: string;
    requestedSpaceId: string | undefined;
    sourceThread: Pick<Thread, "projectId" | "spaceId"> | null;
  },
): string | null {
  if (args.requestedSpaceId !== undefined) {
    if (!getSpaceById(deps.db, args.requestedSpaceId)) {
      throw new ApiError(404, "space_not_found", "Space not found");
    }
  }
  const { relativeProjectId, spaceId } = inheritedSpace(deps, args);
  const space = spaceId === null ? null : getSpaceById(deps.db, spaceId);
  if (space !== null) {
    assertSpaceAcceptsThread(deps, {
      projectId: args.projectId,
      relativeProjectId,
      requestedSpaceId: args.requestedSpaceId,
      space,
    });
  }
  const boundSpaceId = environmentSpaceId(args.environment);
  if (boundSpaceId !== undefined && boundSpaceId !== spaceId) {
    throw new ApiError(
      400,
      "invalid_request",
      "space-workspace environment must use the thread's own Space",
    );
  }
  return spaceId;
}

export function forkCreateRequestFields(
  deps: Pick<AppDeps, "db">,
  requestInput: {
    environment: CreateThreadEnvironment;
    projectId: string;
    spaceId?: string | undefined;
  },
  requestedEnvironment: ResolvedCreateThreadEnvironment,
  relatives: {
    parentThread: { id: string } | null;
    sourceThread: Pick<Thread, "projectId" | "spaceId"> | null;
  },
): {
  promotionTarget: "worktree" | "branch";
  spaceId: string | null;
  worktreePromotion: ThreadWorktreePromotion;
} {
  return {
    promotionTarget:
      requestInput.environment.type === "project-default"
        ? (requestInput.environment.promotion ?? "worktree")
        : "worktree",
    spaceId: resolveCreateSpaceId(deps, {
      environment: requestedEnvironment,
      parentThreadId: relatives.parentThread?.id ?? null,
      projectId: requestInput.projectId,
      requestedSpaceId: requestInput.spaceId,
      sourceThread: relatives.sourceThread,
    }),
    worktreePromotion: resolveCreateThreadWorktreePromotion({
      requestedEnvironment: requestInput.environment,
      resolvedEnvironment: requestedEnvironment,
    }),
  };
}
