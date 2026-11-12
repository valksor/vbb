import { describe, expect, it } from "vitest";
import {
  publicApiRoutes,
  threadHeadStateResponseSchema,
  threadMcpAuthCallbackQuerySchema,
  threadMcpAuthFinishRequestSchema,
  threadMcpAuthStartResponseSchema,
  threadMcpHeadStateSchema,
  threadMcpPromptCatalogSchema,
  threadMcpPromptsResolveRequestSchema,
  threadMcpPromptsResolveResponseSchema,
  threadMcpResourceCatalogSchema,
  threadMcpResourcesReadRequestSchema,
  threadMcpResourcesReadResponseSchema,
} from "../src/index.js";

const resourceSnapshot = {
  version: 1,
  kind: "resource",
  origin: {
    serverName: "fixtures",
    hostId: "host_fixture",
    configSnapshotId: "snapshot_fixture",
  },
  requestedUri: "fixture://binary",
  result: {
    contents: [
      {
        uri: "fixture://binary",
        mimeType: "application/octet-stream",
        blob: "AQID",
        _meta: { binary: true },
      },
    ],
    _meta: { requestId: "read_fixture" },
  },
};

const promptSnapshot = {
  version: 1,
  kind: "prompt",
  origin: {
    serverName: "fixtures",
    hostId: "host_fixture",
    configSnapshotId: "snapshot_fixture",
  },
  name: "review",
  arguments: { language: "typescript" },
  result: {
    description: "A fixture prompt",
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: "First message",
          annotations: { audience: ["assistant"], priority: 1 },
          _meta: { position: 1 },
        },
      },
      {
        role: "assistant",
        content: {
          type: "image",
          data: "AQID",
          mimeType: "image/png",
          _meta: { position: 2 },
        },
      },
    ],
    _meta: { requestId: "prompt_fixture" },
  },
};

describe("thread MCP public contracts", () => {
  it("keeps resource catalogs strict while preserving optional display fields", () => {
    const catalog = {
      sessionId: "mcp_session",
      resources: [
        {
          serverName: "fixtures",
          uri: "fixture://one",
          name: "one",
          title: null,
          description: null,
          mimeType: null,
        },
      ],
      resourceTemplates: [
        {
          serverName: "fixtures",
          uriTemplate: "fixture://{name}",
          name: "template",
          title: "Template",
          description: null,
          mimeType: "text/plain",
          variables: ["name"],
        },
      ],
    };

    expect(threadMcpResourceCatalogSchema.parse(catalog)).toEqual(catalog);
    expect(
      threadMcpResourceCatalogSchema.safeParse({ ...catalog, extra: true })
        .success,
    ).toBe(false);
  });

  it("models prompt catalog choices and optional no-MCP head state", () => {
    const prompts = {
      sessionId: "mcp_session",
      prompts: [
        {
          serverName: "fixtures",
          name: "review",
          commandName: "mcp/fixtures/review",
          title: "",
          description: "",
          arguments: [
            { name: "language", description: "", required: false },
          ],
        },
      ],
    };
    const headState = {
      sessionId: "mcp_session",
      prompts: prompts.prompts,
      authorizations: [],
      error: null,
    };

    expect(threadMcpPromptCatalogSchema.parse(prompts)).toEqual(prompts);
    expect(threadMcpHeadStateSchema.parse(headState)).toEqual(headState);
    expect(threadHeadStateResponseSchema.shape.mcp.isOptional()).toBe(true);
  });

  it("requires one strict resource selector", () => {
    const literalVariables = JSON.parse(
      '{"__proto__":"literal","constructor":"value","space":"  literal  "}',
    );
    expect(
      threadMcpResourcesReadRequestSchema.safeParse({
        sessionId: "mcp_session",
        serverName: "fixtures",
        uri: "fixture://one",
      }).success,
    ).toBe(true);
    expect(
      threadMcpResourcesReadRequestSchema.safeParse({
        sessionId: "mcp_session",
        serverName: "fixtures",
        uriTemplate: "fixture://{name}",
        variables: { name: "one" },
      }).success,
    ).toBe(true);
    expect(
      threadMcpResourcesReadRequestSchema.safeParse({
        sessionId: "mcp_session",
        serverName: "fixtures",
        uri: "fixture://one",
        uriTemplate: "fixture://{name}",
        variables: { name: "one" },
      }).success,
    ).toBe(false);
    const templateRequest = threadMcpResourcesReadRequestSchema.parse({
      sessionId: "mcp_session",
      serverName: "fixtures",
      uriTemplate: "fixture://{name}",
      variables: literalVariables,
    });
    const promptRequest = threadMcpPromptsResolveRequestSchema.parse({
      sessionId: "mcp_session",
      serverName: "fixtures",
      name: "review",
      arguments: literalVariables,
    });
    if ("variables" in templateRequest) {
      expect(templateRequest.variables).toBe(literalVariables);
      expect(Object.hasOwn(templateRequest.variables, "__proto__")).toBe(true);
    }
    expect(promptRequest.arguments).toBe(literalVariables);
    expect(Object.hasOwn(promptRequest.arguments, "__proto__")).toBe(true);
    expect(
      threadMcpPromptsResolveRequestSchema.safeParse({
        sessionId: "mcp_session",
        serverName: "fixtures",
        name: "review",
        arguments: { invalid: 1 },
      }).success,
    ).toBe(false);
  });

  it("distinguishes OAuth callbacks and explicit cancellation", () => {
    expect(
      threadMcpAuthCallbackQuerySchema.safeParse({
        state: "state_fixture",
        code: "code_fixture",
        iss: "https://issuer.example",
      }).success,
    ).toBe(true);
    expect(
      threadMcpAuthCallbackQuerySchema.safeParse({
        state: "state_fixture",
        error: "access_denied",
        error_description: "Cancelled",
      }).success,
    ).toBe(true);
    expect(
      threadMcpAuthCallbackQuerySchema.safeParse({
        state: "state_fixture",
        code: "code_fixture",
        error: "access_denied",
      }).success,
    ).toBe(false);
    expect(
      threadMcpAuthCallbackQuerySchema.safeParse({
        state: ["state_fixture", "other"],
        code: "code_fixture",
      }).success,
    ).toBe(false);
    expect(
      threadMcpAuthFinishRequestSchema.parse({
        attemptId: "attempt_fixture",
        outcome: "cancelled",
      }),
    ).toEqual({ attemptId: "attempt_fixture", outcome: "cancelled" });
    expect(
      threadMcpAuthStartResponseSchema.parse({ state: "authorized" }),
    ).toEqual({ state: "authorized" });
    expect(
      threadMcpAuthStartResponseSchema.safeParse({
        state: "pending",
        attemptId: "attempt_fixture",
        authorizationUrl: "https://issuer.example/authorize",
        expiresAt: 1,
      }).success,
    ).toBe(true);
    expect(
      threadMcpAuthStartResponseSchema.safeParse({
        state: "pending",
        attemptId: "attempt_fixture",
        authorizationUrl: "javascript:alert(1)",
        expiresAt: 1,
      }).success,
    ).toBe(false);
    expect(
      threadMcpAuthFinishRequestSchema.safeParse({
        attemptId: "attempt_fixture",
        outcome: "callback",
        callbackUrl: "http://localhost:3000/callback",
      }).success,
    ).toBe(true);
    expect(
      threadMcpAuthFinishRequestSchema.safeParse({
        attemptId: "attempt_fixture",
        outcome: "callback",
        callbackUrl: "file:///tmp/callback",
      }).success,
    ).toBe(false);
  });

  it("reuses complete MCP snapshots without replacing protocol results", () => {
    const resource = threadMcpResourcesReadResponseSchema.parse(resourceSnapshot);
    const prompt = threadMcpPromptsResolveResponseSchema.parse(promptSnapshot);

    expect(resource).toEqual(resourceSnapshot);
    expect(prompt).toEqual(promptSnapshot);
  });

  it("registers each MCP workflow route in the thread API family", () => {
    expect(publicApiRoutes.threads.mcpAuthStart.path).toBe(
      "/threads/:id/mcp/auth/start",
    );
    expect(publicApiRoutes.threads.mcpAuthFinish.path).toBe(
      "/threads/:id/mcp/auth/finish",
    );
    expect(publicApiRoutes.threads.mcpAuthDisconnect.path).toBe(
      "/threads/:id/mcp/auth/disconnect",
    );
    expect(publicApiRoutes.threads.mcpResourcesList.path).toBe(
      "/threads/:id/mcp/resources",
    );
    expect(publicApiRoutes.threads.mcpResourcesRead.path).toBe(
      "/threads/:id/mcp/resources/read",
    );
    expect(publicApiRoutes.threads.mcpPromptsList.path).toBe(
      "/threads/:id/mcp/prompts",
    );
    expect(publicApiRoutes.threads.mcpPromptsResolve.path).toBe(
      "/threads/:id/mcp/prompts/resolve",
    );
    expect(publicApiRoutes.threads.mcpAuthCallback.path).toBe(
      "/threads/:id/mcp/auth/callback",
    );
  });
});
