import { getSpaceById, getThread } from "@bb/db";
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

function inheritedSpaceId(
  deps: Pick<AppDeps, "db">,
  args: {
    parentThreadId: string | null;
    requestedSpaceId: string | undefined;
    sourceThread: Pick<Thread, "spaceId"> | null;
  },
): string | null {
  const parentSpaceId =
    args.parentThreadId === null
      ? null
      : (getThread(deps.db, args.parentThreadId)?.spaceId ?? null);
  return (
    args.requestedSpaceId ?? parentSpaceId ?? args.sourceThread?.spaceId ?? null
  );
}

export function resolveSpaceDefaultEnvironment(
  deps: Pick<AppDeps, "db">,
  args: {
    environment: ResolvedCreateThreadEnvironment;
    parentThread: { id: string } | null;
    projectId: string;
    requestedEnvironment: CreateThreadEnvironment;
    requestedSpaceId: string | undefined;
    sourceThread: Pick<Thread, "spaceId"> | null;
  },
): ResolvedCreateThreadEnvironment {
  if (
    args.projectId !== PERSONAL_PROJECT_ID ||
    args.requestedEnvironment.type !== "project-default" ||
    args.environment.type !== "provider" ||
    args.environment.environmentProviderId !==
      DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace
  ) {
    return args.environment;
  }
  const spaceId = inheritedSpaceId(deps, {
    parentThreadId: args.parentThread?.id ?? null,
    requestedSpaceId: args.requestedSpaceId,
    sourceThread: args.sourceThread,
  });
  if (spaceId === null) {
    return args.environment;
  }
  return {
    ...args.environment,
    environmentProviderId: SPACE_WORKSPACE_PROVIDER_ID,
    inputs: { spaceId },
  };
}

function resolveCreateSpaceId(
  deps: Pick<AppDeps, "db">,
  args: {
    environment: ResolvedCreateThreadEnvironment;
    parentThreadId: string | null;
    requestedSpaceId: string | undefined;
    sourceThread: Pick<Thread, "spaceId"> | null;
  },
): string | null {
  if (args.requestedSpaceId !== undefined) {
    if (!getSpaceById(deps.db, args.requestedSpaceId)) {
      throw new ApiError(404, "space_not_found", "Space not found");
    }
  }
  const spaceId = inheritedSpaceId(deps, args);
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
    spaceId?: string | undefined;
  },
  requestedEnvironment: ResolvedCreateThreadEnvironment,
  relatives: {
    parentThread: { id: string } | null;
    sourceThread: Pick<Thread, "spaceId"> | null;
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
      requestedSpaceId: requestInput.spaceId,
      sourceThread: relatives.sourceThread,
    }),
    worktreePromotion: resolveCreateThreadWorktreePromotion({
      requestedEnvironment: requestInput.environment,
      resolvedEnvironment: requestedEnvironment,
    }),
  };
}
