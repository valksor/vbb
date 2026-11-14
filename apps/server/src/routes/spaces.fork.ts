import {
  createSpace,
  createSpaceId,
  deleteSpace,
  getSpaceById,
  getProject,
  getSpaceByName,
  listSpaces,
  listSpaceThreads,
  listSpaceThreadSummaries,
  normalizeSpaceName,
  updateSpace,
} from "@bb/db";
import { PERSONAL_PROJECT_ID } from "@bb/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@bb/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import {
  resolveRequestSource,
  type ResolvePluginRpcCaller,
} from "../request-context.js";
import { unsafeSpaceBriefReason } from "../services/spaces/space-brief-safety.fork.js";
import {
  serverSpaceDirectory,
  toSpaceResponse,
  toSpaceResponses,
  validateSpaceDirectoryRoot,
} from "../services/spaces/space-directory.fork.js";
import type { AppDeps } from "../types.js";

function requireSpace(deps: Pick<AppDeps, "db">, id: string) {
  const space = getSpaceById(deps.db, id);
  if (!space) {
    throw new ApiError(404, "space_not_found", "Space not found");
  }
  return space;
}

function assertUserMayChangeSpacePolicy(
  callerThreadId: string | null,
  payload: {
    archived?: boolean | undefined;
    directoryRoot?: string | null | undefined;
    projectIds?: string[] | undefined;
  },
): void {
  if (
    callerThreadId !== null &&
    (payload.directoryRoot !== undefined ||
      payload.projectIds !== undefined ||
      payload.archived !== undefined)
  ) {
    throw new ApiError(
      403,
      "space_policy_user_only",
      "Only the user can change a Space's directory, allowed projects, or archive state. Use Settings → Valksor → Spaces.",
    );
  }
}

function assertSpaceProjectIds(
  deps: Pick<AppDeps, "db">,
  projectIds: string[] | undefined,
): void {
  for (const projectId of projectIds ?? []) {
    if (
      projectId === PERSONAL_PROJECT_ID ||
      getProject(deps.db, projectId) === null
    ) {
      throw new ApiError(400, "invalid_request", `Unknown project: ${projectId}`);
    }
  }
}

function throwDirectoryInUse(): never {
  throw new ApiError(
    409,
    "space_directory_in_use",
    "This Space's directory is in use by its threads and cannot change. Create a new Space to use another directory.",
  );
}

function throwDuplicateSpaceName(): never {
  throw new ApiError(409, "space_name_conflict", "Space name already exists");
}

export function registerSpaceRoutes(
  app: Hono,
  deps: AppDeps,
  plugins: { resolveRpcCaller: ResolvePluginRpcCaller },
): void {
  const routes = publicApiRoutes.spaces;
  const { del, get, patch, post } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  const dataDir = deps.config.dataDir;

  get(routes.list, (context) =>
    context.json(toSpaceResponses(deps, dataDir, listSpaces(deps.db))),
  );

  get(routes.get, (context) => {
    const space = requireSpace(deps, context.req.param("id"));
    return context.json({
      ...toSpaceResponse(deps, dataDir, space),
      threads: listSpaceThreads(deps.db, space.id).map((thread) => ({
        id: thread.id,
        title: thread.title ?? thread.titleFallback,
        projectId: thread.projectId,
        projectName: thread.projectName,
        status: thread.status,
        archivedAt: thread.archivedAt,
      })),
      summaries: listSpaceThreadSummaries(deps.db, space.id).map((row) => ({
        threadId: row.threadId,
        summary: row.summary,
        updatedAt: row.updatedAt,
        kind: "model-generated" as const,
      })),
    });
  });

  post(routes.create, async (context, payload) => {
    const source = resolveRequestSource(context, plugins.resolveRpcCaller);
    const callerThreadId =
      source.kind === "cli" ? source.callerThreadId : null;
    assertUserMayChangeSpacePolicy(callerThreadId, payload);
    const brief = payload.brief ?? "";
    if (callerThreadId !== null && brief.trim().length > 0) {
      const reason = unsafeSpaceBriefReason(brief.trim());
      if (reason !== null) {
        throw new ApiError(
          400,
          "invalid_request",
          `Space brief ${reason}; the Space was not created`,
        );
      }
    }
    const name = normalizeSpaceName(payload.name);
    if (name !== null && getSpaceByName(deps.db, name) !== null) {
      throwDuplicateSpaceName();
    }
    assertSpaceProjectIds(deps, payload.projectIds);
    const directoryRoot =
      payload.directoryRoot === undefined
        ? null
        : await validateSpaceDirectoryRoot(payload.directoryRoot);
    const result = createSpace(deps.db, deps.hub, {
      id: createSpaceId(),
      name: payload.name,
      ...(payload.brief === undefined ? {} : { brief: payload.brief }),
      briefUpdatedBy: callerThreadId,
      directoryRoot,
      ...(payload.projectIds === undefined
        ? {}
        : { projectIds: payload.projectIds }),
    });
    if (result.status === "duplicate") {
      throwDuplicateSpaceName();
    }
    return context.json(toSpaceResponse(deps, dataDir, result.space), 201);
  });

  patch(routes.update, async (context, payload) => {
    requireSpace(deps, payload.id);
    const source = resolveRequestSource(context, plugins.resolveRpcCaller);
    const callerThreadId =
      source.kind === "cli" ? source.callerThreadId : null;
    assertUserMayChangeSpacePolicy(callerThreadId, payload);
    if (callerThreadId !== null && payload.brief !== undefined) {
      const reason = unsafeSpaceBriefReason(payload.brief.trim());
      if (reason !== null) {
        throw new ApiError(
          400,
          "invalid_request",
          `Space brief ${reason}; the brief was not changed`,
        );
      }
    }
    assertSpaceProjectIds(deps, payload.projectIds);
    const directoryRoot =
      payload.directoryRoot === undefined || payload.directoryRoot === null
        ? payload.directoryRoot
        : await validateSpaceDirectoryRoot(payload.directoryRoot);
    const result = updateSpace(deps.db, deps.hub, {
      id: payload.id,
      ...(payload.name === undefined ? {} : { name: payload.name }),
      ...(payload.brief === undefined
        ? {}
        : { brief: payload.brief, briefUpdatedBy: callerThreadId }),
      ...(directoryRoot === undefined ? {} : { directoryRoot }),
      ...(payload.projectIds === undefined
        ? {}
        : { projectIds: payload.projectIds }),
      ...(payload.archived === undefined ? {} : { archived: payload.archived }),
    });
    if (result.status === "not_found") {
      throw new ApiError(404, "space_not_found", "Space not found");
    }
    if (result.status === "duplicate") {
      throwDuplicateSpaceName();
    }
    if (result.status === "locked") {
      throwDirectoryInUse();
    }
    return context.json(toSpaceResponse(deps, dataDir, result.space));
  });

  del(routes.delete, (context, payload) => {
    const result = deleteSpace(deps.db, deps.hub, { id: payload.id });
    if (!result) {
      throw new ApiError(404, "space_not_found", "Space not found");
    }
    return context.json({
      id: result.space.id,
      directory: serverSpaceDirectory(dataDir, result.space),
      updatedThreadCount: result.threadIds.length,
    });
  });
}
