import { getSpaceById, getThread } from "@bb/db";
import type { Thread, ThreadWorktreePromotion } from "@bb/domain";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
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
  const parentSpaceId =
    args.parentThreadId === null
      ? null
      : (getThread(deps.db, args.parentThreadId)?.spaceId ?? null);
  const spaceId =
    args.requestedSpaceId ??
    parentSpaceId ??
    args.sourceThread?.spaceId ??
    null;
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
