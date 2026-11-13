import { mkdir, rm } from "node:fs/promises";
import {
  createSpace,
  createSpaceId,
  deleteSpace,
  getSpaceById,
  getSpaceByName,
  listSpaces,
  listSpaceThreads,
  listSpaceThreadSummaries,
  normalizeSpaceName,
  updateSpace,
} from "@bb/db";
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
} from "../services/spaces/space-directory.fork.js";
import type { AppDeps } from "../types.js";

function requireSpace(deps: Pick<AppDeps, "db">, id: string) {
  const space = getSpaceById(deps.db, id);
  if (!space) {
    throw new ApiError(404, "space_not_found", "Space not found");
  }
  return space;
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
    context.json(listSpaces(deps.db).map((row) => toSpaceResponse(dataDir, row))),
  );

  get(routes.get, (context) => {
    const space = requireSpace(deps, context.req.param("id"));
    return context.json({
      ...toSpaceResponse(dataDir, space),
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
    const id = createSpaceId();
    const directory = serverSpaceDirectory(dataDir, id);
    await mkdir(directory, { recursive: true });
    const result = createSpace(deps.db, deps.hub, {
      id,
      name: payload.name,
      ...(payload.brief === undefined ? {} : { brief: payload.brief }),
      briefUpdatedBy: callerThreadId,
    });
    if (result.status === "duplicate") {
      await rm(directory, { recursive: true, force: true });
      throwDuplicateSpaceName();
    }
    return context.json(toSpaceResponse(dataDir, result.space), 201);
  });

  patch(routes.update, (context, payload) => {
    requireSpace(deps, payload.id);
    const source = resolveRequestSource(context, plugins.resolveRpcCaller);
    const callerThreadId =
      source.kind === "cli" ? source.callerThreadId : null;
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
    const result = updateSpace(deps.db, deps.hub, {
      id: payload.id,
      ...(payload.name === undefined ? {} : { name: payload.name }),
      ...(payload.brief === undefined
        ? {}
        : { brief: payload.brief, briefUpdatedBy: callerThreadId }),
    });
    if (result.status === "not_found") {
      throw new ApiError(404, "space_not_found", "Space not found");
    }
    if (result.status === "duplicate") {
      throwDuplicateSpaceName();
    }
    return context.json(toSpaceResponse(dataDir, result.space));
  });

  del(routes.delete, (context, payload) => {
    const result = deleteSpace(deps.db, deps.hub, { id: payload.id });
    if (!result) {
      throw new ApiError(404, "space_not_found", "Space not found");
    }
    return context.json({
      id: result.space.id,
      directory: serverSpaceDirectory(dataDir, result.space.id),
      updatedThreadCount: result.threadIds.length,
    });
  });
}
