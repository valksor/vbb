import { createEventId, getPendingInteraction } from "@bb/db";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@bb/server-contract";
import type { Hono } from "hono";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import {
  resolveRequestSource,
  type ResolvePluginRpcCaller,
} from "../../request-context.js";
import { requirePublicThread } from "../../services/lib/entity-lookup.js";
import { getActiveTurnId } from "../../services/threads/thread-events.js";
import {
  createTerminalHandoff,
  getTerminalHandoff,
  getTerminalHandoffTargets,
  launchTerminalHandoff,
  resolveTerminalHandoff,
} from "../../services/terminals/terminal-handoffs.fork.js";

export function registerTerminalHandoffRoutes(
  app: Hono,
  deps: AppDeps,
  plugins: { resolveRpcCaller: ResolvePluginRpcCaller },
): void {
  const { get, post } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  const routes = publicApiRoutes.terminalHandoffs;
  const caller = (context: Parameters<typeof resolveRequestSource>[0]) => {
    const source = resolveRequestSource(context, plugins.resolveRpcCaller);
    return source.kind === "cli" ? source.callerThreadId : null;
  };
  const identity = (id: string, callerThreadId: string | null) => {
    if (!/^pint_[23456789abcdefghijkmnpqrstuvwxyz]{10}$/.test(id))
      throw new ApiError(
        400,
        "invalid_request",
        "Invalid pending interaction id",
      );
    const row = getPendingInteraction(deps.db, id);
    if (!row)
      throw new ApiError(404, "invalid_request", "Terminal handoff not found.");
    const thread = requirePublicThread(deps.db, row.threadId);
    return { id, threadId: thread.id, callerThreadId };
  };
  post(routes.create, (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const callerThreadId = caller(context);
    if (callerThreadId !== null && callerThreadId !== thread.id)
      throw new ApiError(
        403,
        "invalid_request",
        "The terminal handoff does not belong to this thread.",
      );
    const turnId =
      callerThreadId === null ? null : getActiveTurnId(deps, thread.id);
    if (callerThreadId !== null && turnId === null)
      throw new ApiError(
        409,
        "invalid_request",
        "This thread has no active turn for a terminal handoff.",
      );
    return context.json(
      createTerminalHandoff(deps, {
        threadId: thread.id,
        callerThreadId,
        source: turnId === null ? null : { turnId, callId: createEventId() },
        ...payload,
      }),
      201,
    );
  });
  get(routes.get, (context) =>
    context.json(
      getTerminalHandoff(
        deps,
        identity(context.req.param("handoffId"), caller(context)),
      ),
    ),
  );
  get(routes.targets, async (context) =>
    context.json(
      await getTerminalHandoffTargets(
        deps,
        identity(context.req.param("handoffId"), caller(context)),
      ),
    ),
  );
  post(routes.launch, async (context, payload) =>
    context.json(
      await launchTerminalHandoff(deps, {
        ...identity(context.req.param("handoffId"), caller(context)),
        ...payload,
        again: payload.again ?? false,
      }),
    ),
  );
  post(routes.resolve, async (context, payload) =>
    context.json(
      await resolveTerminalHandoff(deps, {
        ...identity(context.req.param("handoffId"), caller(context)),
        resolution: payload,
      }),
    ),
  );
}
