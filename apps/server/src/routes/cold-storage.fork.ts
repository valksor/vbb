import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@bb/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import {
  getColdStorageSettings,
  getCachedColdStorageStatus,
  updateColdStorageSettings,
} from "../services/threads/cold-storage-moves.fork.js";
import type { AppDeps } from "../types.js";

export function registerColdStorageRoutes(app: Hono, deps: AppDeps): void {
  const routes = publicApiRoutes.coldStorage;
  const { get, patch } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });

  get(routes.status, async (context) =>
    context.json(await getCachedColdStorageStatus(deps)),
  );

  get(routes.settings, (context) =>
    context.json(getColdStorageSettings(deps)),
  );

  patch(routes.updateSettings, (context, payload) => {
    const settings = updateColdStorageSettings(deps, payload);
    deps.logger.info({ settings }, "Cold storage settings updated");
    return context.json(settings);
  });
}
