import { UriTemplate } from "@modelcontextprotocol/sdk/shared/uriTemplate.js";
import type {
  McpContextSnapshot,
  McpPreparedSession,
  McpSessionScope,
} from "@bb/domain";
import { callHostOnlineRpcForWork } from "../hosts/online-rpc.js";
import type { AppDeps, WorkSessionDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { mcpSessionStale } from "./errors.js";
import type { McpSessionService } from "./sessions.js";

type McpContextDeps = WorkSessionDeps & Pick<AppDeps, "machineAuth">;

interface ActiveMcpContext {
  scope: McpSessionScope;
  session: McpPreparedSession;
}

function requireActiveContext(
  sessions: McpSessionService,
  args: { sessionId: string; threadId: string },
): ActiveMcpContext {
  const prepared = sessions.prepared(args.threadId, args.sessionId);
  if (prepared === null) throw mcpSessionStale();
  return prepared;
}

function resourceCatalog(session: McpPreparedSession) {
  return {
    resources: session.catalogs.flatMap((catalog) =>
      catalog.resources.map((resource) => ({
        description: resource.description ?? null,
        mimeType: resource.mimeType ?? null,
        name: resource.name,
        serverName: catalog.serverName,
        title: resource.title ?? null,
        uri: resource.uri,
      })),
    ),
    resourceTemplates: session.catalogs.flatMap((catalog) =>
      catalog.resourceTemplates.map((resourceTemplate) => ({
        description: resourceTemplate.description ?? null,
        mimeType: resourceTemplate.mimeType ?? null,
        name: resourceTemplate.name,
        serverName: catalog.serverName,
        title: resourceTemplate.title ?? null,
        uriTemplate: resourceTemplate.uriTemplate,
        variables: new UriTemplate(resourceTemplate.uriTemplate).variableNames,
      })),
    ),
  };
}

function promptCatalog(session: McpPreparedSession) {
  return session.catalogs.flatMap((catalog) =>
    catalog.prompts.map((prompt) => ({
      arguments: (prompt.arguments ?? []).map((argument) => ({
        description: argument.description ?? null,
        name: argument.name,
        required: argument.required === true,
      })),
      commandName: `mcp/${encodeURIComponent(catalog.serverName)}/${encodeURIComponent(prompt.name)}`,
      description: prompt.description ?? null,
      name: prompt.name,
      serverName: catalog.serverName,
      title: prompt.title ?? null,
    })),
  );
}

export class McpContextService {
  constructor(private readonly sessions: McpSessionService) {}

  async resources(
    deps: McpContextDeps,
    args: { sessionId: string; threadId: string },
    signal: AbortSignal,
  ) {
    const active = requireActiveContext(this.sessions, args);
    await Promise.all(
      active.session.catalogs.map(async (catalog) => {
        const result = await callHostOnlineRpcForWork(deps, {
          command: {
            type: "mcp.resources.list",
            binding: active.session.binding,
            scope: active.scope,
            serverName: catalog.serverName,
          },
          hostId: active.scope.hostId,
          signal,
          timeoutMs: 30_000,
        });
        this.sessions.replaceCatalog(
          active.session.binding,
          catalog.serverName,
          { ...result, prompts: catalog.prompts },
        );
      }),
    );
    const refreshed = requireActiveContext(this.sessions, args);
    return {
      sessionId: refreshed.session.binding.sessionId,
      ...resourceCatalog(refreshed.session),
    };
  }

  async prompts(
    deps: McpContextDeps,
    args: { sessionId: string; threadId: string },
    signal: AbortSignal,
  ) {
    const active = requireActiveContext(this.sessions, args);
    await Promise.all(
      active.session.catalogs.map(async (catalog) => {
        const result = await callHostOnlineRpcForWork(deps, {
          command: {
            type: "mcp.prompts.list",
            binding: active.session.binding,
            scope: active.scope,
            serverName: catalog.serverName,
          },
          hostId: active.scope.hostId,
          signal,
          timeoutMs: 30_000,
        });
        this.sessions.replaceCatalog(
          active.session.binding,
          catalog.serverName,
          {
            prompts: result.prompts,
            resourceTemplates: catalog.resourceTemplates,
            resources: catalog.resources,
          },
        );
      }),
    );
    const refreshed = requireActiveContext(this.sessions, args);
    return {
      prompts: promptCatalog(refreshed.session),
      sessionId: refreshed.session.binding.sessionId,
    };
  }

  async readResource(
    deps: McpContextDeps,
    args: {
      sessionId: string;
      serverName: string;
      threadId: string;
      uri?: string;
      uriTemplate?: string;
      variables?: Record<string, string>;
    },
    signal: AbortSignal,
  ): Promise<McpContextSnapshot> {
    const active = requireActiveContext(this.sessions, args);
    const catalog = active.session.catalogs.find(
      (entry) => entry.serverName === args.serverName,
    );
    if (catalog === undefined) throw this.resourceUnavailable();
    const requestedUri = this.resolveResourceUri(catalog, args);
    const result = await callHostOnlineRpcForWork(deps, {
      command: {
        type: "mcp.resources.read",
        binding: active.session.binding,
        scope: active.scope,
        serverName: args.serverName,
        uri: requestedUri,
      },
      hostId: active.scope.hostId,
      signal,
      timeoutMs: 30_000,
    });
    return {
      kind: "resource",
      origin: {
        configSnapshotId: active.session.binding.snapshotHash,
        hostId: active.scope.hostId,
        serverName: args.serverName,
      },
      requestedUri,
      result,
      version: 1,
    };
  }

  async resolvePrompt(
    deps: McpContextDeps,
    args: {
      arguments: Record<string, string>;
      name: string;
      serverName: string;
      sessionId: string;
      threadId: string;
    },
    signal: AbortSignal,
  ): Promise<McpContextSnapshot> {
    const active = requireActiveContext(this.sessions, args);
    const catalog = active.session.catalogs.find(
      (entry) => entry.serverName === args.serverName,
    );
    const prompt = catalog?.prompts.find((entry) => entry.name === args.name);
    if (prompt === undefined) {
      throw new ApiError(
        404,
        "mcp_resource_unavailable",
        "The selected MCP resource is no longer available. Select it again.",
      );
    }
    for (const argument of prompt.arguments ?? []) {
      if (argument.required && !Object.hasOwn(args.arguments, argument.name)) {
        throw new ApiError(
          400,
          "mcp_prompt_argument_missing",
          `MCP prompt "${args.serverName}/${args.name}" requires argument "${argument.name}".`,
        );
      }
    }
    const result = await callHostOnlineRpcForWork(deps, {
      command: {
        type: "mcp.prompts.get",
        arguments: args.arguments,
        binding: active.session.binding,
        name: args.name,
        scope: active.scope,
        serverName: args.serverName,
      },
      hostId: active.scope.hostId,
      signal,
      timeoutMs: 30_000,
    });
    return {
      arguments: args.arguments,
      kind: "prompt",
      name: args.name,
      origin: {
        configSnapshotId: active.session.binding.snapshotHash,
        hostId: active.scope.hostId,
        serverName: args.serverName,
      },
      result,
      version: 1,
    };
  }

  private resolveResourceUri(
    catalog: McpPreparedSession["catalogs"][number],
    args: {
      uri?: string;
      uriTemplate?: string;
      variables?: Record<string, string>;
    },
  ): string {
    if (
      args.uri !== undefined &&
      catalog.resources.some((resource) => resource.uri === args.uri)
    ) {
      return args.uri;
    }
    const variables = args.variables;
    if (args.uriTemplate !== undefined && variables !== undefined) {
      const resourceTemplate = catalog.resourceTemplates.find(
        (entry) => entry.uriTemplate === args.uriTemplate,
      );
      if (resourceTemplate !== undefined) {
        const names = new UriTemplate(resourceTemplate.uriTemplate)
          .variableNames;
        const variableNames = Object.keys(variables);
        if (
          names.length !== variableNames.length ||
          names.some((name) => !Object.hasOwn(variables, name))
        ) {
          throw this.resourceUnavailable();
        }
        return new UriTemplate(resourceTemplate.uriTemplate).expand(variables);
      }
    }
    throw this.resourceUnavailable();
  }

  private resourceUnavailable(): ApiError {
    return new ApiError(
      404,
      "mcp_resource_unavailable",
      "The selected MCP resource is no longer available. Select it again.",
    );
  }
}
