import {
  defineRoute,
  jsonRequest,
  jsonResponse,
  noRequest,
  optionalQueryRequest,
  type EmptyInput,
} from "@bb/hono-typed-routes";
import {
  backgroundTaskOutputQuerySchema,
  type BackgroundTaskOutputQuery,
  type BackgroundTaskOutputResponse,
} from "./api/background-task-output.js";
import {
  spendRollupQuerySchema,
  type SpendBackfillResponse,
  type SpendRollupQuery,
  type SpendRollupResponse,
} from "./api/spend.js";
import {
  coldStorageSettingsUpdateSchema,
  type ColdStorageSettingsResponse,
  type ColdStorageSettingsUpdate,
  type ColdStorageStatusResponse,
  type ThreadHistoryRestoreResponse,
} from "./api/cold-storage.fork.js";
import {
  createSpaceRequestSchema,
  deleteSpaceRequestSchema,
  updateSpaceRequestSchema,
  type CreateSpaceRequest,
  type DeleteSpaceRequest,
  type DeleteSpaceResponse,
  type Space,
  type SpaceDetailResponse,
  type UpdateSpaceRequest,
} from "./api/spaces.fork.js";
import type { ApiError } from "./errors.js";
import type { ThreadExecutionProfileResponse } from "./api/execution-profile.fork.js";
import type { PathId } from "./common.js";
import { branchPromotionRoutes } from "./branch-promotion-routes.fork.js";

type PathThreadBackgroundTask = { param: { id: string; itemId: string } };

export const forkThreadRoutes = {
  ...branchPromotionRoutes,
  backgroundTaskOutput: defineRoute({
    path: "/threads/:id/background-tasks/:itemId/output",
    method: "get",
    request: optionalQueryRequest<
      PathThreadBackgroundTask,
      BackgroundTaskOutputQuery
    >(backgroundTaskOutputQuerySchema),
    response: jsonResponse<BackgroundTaskOutputResponse>(),
  }),
  executionProfile: defineRoute({
    path: "/threads/:id/execution-profile",
    method: "get",
    request: noRequest<PathId>(),
    response: jsonResponse<ThreadExecutionProfileResponse>(),
  }),
  restoreHistory: defineRoute({
    path: "/threads/:id/history/restore",
    method: "post",
    request: noRequest<PathId>(),
    response: jsonResponse<ThreadHistoryRestoreResponse>(),
  }),
};

export const forkTopLevelRoutes = {
  coldStorage: {
    status: defineRoute({
      path: "/cold-storage/status",
      method: "get",
      request: noRequest(),
      response: jsonResponse<ColdStorageStatusResponse>(),
    }),
    settings: defineRoute({
      path: "/cold-storage/settings",
      method: "get",
      request: noRequest(),
      response: jsonResponse<ColdStorageSettingsResponse>(),
    }),
    updateSettings: defineRoute({
      path: "/cold-storage/settings",
      method: "patch",
      request: jsonRequest<EmptyInput, ColdStorageSettingsUpdate>(
        coldStorageSettingsUpdateSchema,
      ),
      response: jsonResponse<ColdStorageSettingsResponse>(),
    }),
  },
  spaces: {
    list: defineRoute({
      path: "/spaces",
      method: "get",
      request: noRequest<EmptyInput>(),
      response: jsonResponse<Space[]>(),
    }),
    get: defineRoute({
      path: "/spaces/:id",
      method: "get",
      request: noRequest<PathId>(),
      response: [
        jsonResponse<SpaceDetailResponse>(),
        jsonResponse<ApiError>({ status: 404 }),
      ],
    }),
    create: defineRoute({
      path: "/spaces",
      method: "post",
      request: jsonRequest<EmptyInput, CreateSpaceRequest>(
        createSpaceRequestSchema,
      ),
      response: [
        jsonResponse<Space>({ status: 201 }),
        jsonResponse<ApiError>({ status: 409 }),
      ],
    }),
    update: defineRoute({
      path: "/spaces",
      method: "patch",
      request: jsonRequest<EmptyInput, UpdateSpaceRequest>(
        updateSpaceRequestSchema,
      ),
      response: [
        jsonResponse<Space>(),
        jsonResponse<ApiError>({ status: 404 }),
        jsonResponse<ApiError>({ status: 409 }),
      ],
    }),
    delete: defineRoute({
      path: "/spaces",
      method: "delete",
      request: jsonRequest<EmptyInput, DeleteSpaceRequest>(
        deleteSpaceRequestSchema,
      ),
      response: [
        jsonResponse<DeleteSpaceResponse>(),
        jsonResponse<ApiError>({ status: 404 }),
      ],
    }),
  },
  spend: {
    rollup: defineRoute({
      path: "/spend/rollup",
      method: "get",
      request: optionalQueryRequest<EmptyInput, SpendRollupQuery>(
        spendRollupQuerySchema,
      ),
      response: jsonResponse<SpendRollupResponse>(),
    }),
    backfill: defineRoute({
      path: "/spend/backfill",
      method: "post",
      request: noRequest(),
      response: jsonResponse<SpendBackfillResponse>(),
    }),
  },
};
