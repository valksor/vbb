import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@bb/server-contract";
import type { Hono } from "hono";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import {
  requirePublicThread,
  requireThreadEnvironment,
} from "../../services/lib/entity-lookup.js";
import { assertMcpAuthorizationManagementAllowed } from "../../services/mcp/authorization.js";
import {
  mergeHostAndProviderEnvironment,
  resolveHostEnvironment,
} from "../../services/hosts/host-environment.js";
import { resolvePluginProviderEnv } from "../../services/plugins/plugin-agent-contributions.js";
import { mcpSessionStale } from "../../services/mcp/errors.js";

export async function prepareMcpSessionForThread(
  deps: AppDeps,
  args: { threadId: string; signal: AbortSignal },
) {
  const active = deps.mcpSessions.active(args.threadId);
  if (active !== null) return { session: active, status: "ready" as const };
  const candidate = deps.mcpSessions.candidate(args.threadId);
  if (candidate !== null) {
    const validated = await deps.mcpSessions.validateCandidate(
      deps,
      { binding: candidate.binding, threadId: args.threadId },
      args.signal,
    );
    if (validated !== null) return { session: validated, status: "ready" as const };
  }
  const { environment, thread } = requireThreadEnvironment(
    deps.db,
    args.threadId,
  );
  if (environment.path === null) throw mcpSessionStale();
  const contributedEnv = mergeHostAndProviderEnvironment(
    await resolveHostEnvironment(deps, {
      hostId: environment.hostId,
      projectId: thread.projectId,
    }),
    await resolvePluginProviderEnv({
      providerId: thread.providerId,
      context: {
        hostId: environment.hostId,
        projectId: thread.projectId,
        threadId: thread.id,
      },
    }),
  );
  const hadChallenge =
    deps.mcpSessions.authorizationChallengesForThread(thread.id).length > 0;
  const prepared = await deps.mcpSessions.prepare(
    deps,
    {
      contributedEnv,
      environmentId: environment.id,
      hostId: environment.hostId,
      policy: { permissionEscalation: "ask", permissionMode: "auto" },
      threadId: thread.id,
      workspacePath: environment.path,
    },
    args.signal,
  );
  if (
    prepared.status === "ready" ||
    (prepared.status === "authorization_required" && !hadChallenge)
  ) {
    deps.hub.notifyThread(thread.id, ["interactions-changed"]);
  }
  return prepared;
}

export function registerThreadMcpRoutes(app: Hono, deps: AppDeps): void {
  const { get, post } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  const routes = publicApiRoutes.threads;

  post(routes.mcpAuthStart, async (context, payload) => {
    context.header("cache-control", "no-store");
    assertMcpAuthorizationManagementAllowed(context);
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const result = await deps.mcpAuthorization.start(
      deps,
      {
        serverName: payload.serverName,
        sessionId: payload.sessionId,
        threadId: thread.id,
      },
      context.req.raw.signal,
    );
    deps.hub.notifyThread(thread.id, ["interactions-changed"]);
    return context.json(result);
  });

  post(routes.mcpAuthFinish, async (context, payload) => {
    context.header("cache-control", "no-store");
    assertMcpAuthorizationManagementAllowed(context);
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (payload.outcome === "cancelled") {
      const result = await deps.mcpAuthorization.cancel(
        deps,
        { attemptId: payload.attemptId, threadId: thread.id },
        context.req.raw.signal,
      );
      deps.hub.notifyThread(thread.id, ["interactions-changed"]);
      return context.json(result);
    }
    const result = await deps.mcpAuthorization.finish(
      deps,
      {
        attemptId: payload.attemptId,
        callbackUrl: payload.callbackUrl,
        threadId: thread.id,
      },
      context.req.raw.signal,
    );
    deps.hub.notifyThread(thread.id, ["interactions-changed"]);
    return context.json(result);
  });

  post(routes.mcpAuthDisconnect, async (context, payload) => {
    context.header("cache-control", "no-store");
    assertMcpAuthorizationManagementAllowed(context);
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    await deps.mcpAuthorization.disconnect(
      deps,
      {
        serverName: payload.serverName,
        sessionId: payload.sessionId,
        threadId: thread.id,
      },
      context.req.raw.signal,
    );
    deps.hub.notifyThread(thread.id, ["interactions-changed"]);
    return context.json({ state: "disconnected" as const });
  });

  get(routes.mcpResourcesList, async (context) => {
    context.header("cache-control", "no-store");
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const prepared = await prepareMcpSessionForThread(deps, {
      signal: context.req.raw.signal,
      threadId: thread.id,
    });
    if (prepared.status !== "ready") throw mcpSessionStale();
    return context.json(
      await deps.mcpContext.resources(
        deps,
        { sessionId: prepared.session.binding.sessionId, threadId: thread.id },
        context.req.raw.signal,
      ),
    );
  });

  post(routes.mcpResourcesRead, async (context, payload) => {
    context.header("cache-control", "no-store");
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    return context.json(
      await deps.mcpContext.readResource(
        deps,
        {
          ...("uri" in payload
            ? { uri: payload.uri }
            : {
                uriTemplate: payload.uriTemplate,
                variables: payload.variables,
              }),
          serverName: payload.serverName,
          sessionId: payload.sessionId,
          threadId: thread.id,
        },
        context.req.raw.signal,
      ),
    );
  });

  get(routes.mcpPromptsList, async (context) => {
    context.header("cache-control", "no-store");
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const prepared = await prepareMcpSessionForThread(deps, {
      signal: context.req.raw.signal,
      threadId: thread.id,
    });
    if (prepared.status !== "ready") throw mcpSessionStale();
    return context.json(
      await deps.mcpContext.prompts(
        deps,
        { sessionId: prepared.session.binding.sessionId, threadId: thread.id },
        context.req.raw.signal,
      ),
    );
  });

  post(routes.mcpPromptsResolve, async (context, payload) => {
    context.header("cache-control", "no-store");
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    return context.json(
      await deps.mcpContext.resolvePrompt(
        deps,
        {
          arguments: payload.arguments,
          name: payload.name,
          serverName: payload.serverName,
          sessionId: payload.sessionId,
          threadId: thread.id,
        },
        context.req.raw.signal,
      ),
    );
  });

  get(routes.mcpAuthCallback, async (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    try {
      await deps.mcpAuthorization.finishCallback(
        deps,
        { callbackUrl: context.req.url, threadId: thread.id },
        context.req.raw.signal,
      );
      deps.hub.notifyThread(thread.id, ["interactions-changed"]);
      return callbackHtml(true);
    } catch {
      return callbackHtml(false);
    }
  });
}

function callbackHtml(success: boolean): Response {
  const text = success
    ? "MCP authorization completed. Return to BB."
    : "MCP authorization could not be completed. Return to BB and start authorization again.";
  return new Response(
    `<!doctype html><meta name="referrer" content="no-referrer"><script>history.replaceState(null,"",location.pathname)</script><p>${text}</p>`,
    {
      headers: {
        "cache-control": "no-store",
        "content-type": "text/html; charset=utf-8",
        "referrer-policy": "no-referrer",
      },
    },
  );
}
