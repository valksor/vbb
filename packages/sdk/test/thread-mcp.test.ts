import { describe, expect, it, vi } from "vitest";
import { createBbSdk } from "../src/core.js";
import type { FetchImplementation } from "../src/response.js";
import { createHttpTransport } from "../src/transport-http.js";

interface RecordedRequest {
  body: unknown;
  method: string | undefined;
  url: string;
}

function createRecordingSdk() {
  const requests: RecordedRequest[] = [];
  const fetch = vi.fn<FetchImplementation>(async (input, init) => {
    requests.push({
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      method: init?.method,
      url: String(input),
    });
    return Response.json({
      sessionId: "mcp-session",
      state: "authorized",
    });
  });
  const sdk = createBbSdk({
    transport: createHttpTransport({
      baseUrl: "http://bb.test",
      fetch,
      runtime: "node",
    }),
  });
  return { fetch, requests, sdk };
}

describe("threads.experimental_mcp", () => {
  it("preserves thread ID route paths and sends MCP workflow bodies", async () => {
    const { requests, sdk } = createRecordingSdk();

    await sdk.threads.experimental_mcp.auth.start({
      serverName: "remote tools",
      sessionId: "session-1",
      threadId: "thread / one",
    });
    await sdk.threads.experimental_mcp.auth.finish({
      attemptId: "attempt-1",
      callbackUrl: "https://bb.test/callback?code=one",
      outcome: "callback",
      threadId: "thread / one",
    });
    await sdk.threads.experimental_mcp.auth.disconnect({
      serverName: "remote tools",
      sessionId: "session-1",
      threadId: "thread / one",
    });
    await sdk.threads.experimental_mcp.resources.list({
      threadId: "thread / one",
    });
    await sdk.threads.experimental_mcp.resources.read({
      serverName: "remote tools",
      sessionId: "session-1",
      threadId: "thread / one",
      uriTemplate: "example://{name}",
      variables: { name: "a=b" },
    });
    await sdk.threads.experimental_mcp.prompts.list({
      threadId: "thread / one",
    });
    await sdk.threads.experimental_mcp.prompts.resolve({
      arguments: { optional: "" },
      name: "summarize",
      serverName: "remote tools",
      sessionId: "session-1",
      threadId: "thread / one",
    });

    expect(requests).toEqual([
      {
        body: { serverName: "remote tools", sessionId: "session-1" },
        method: "POST",
        url: "http://bb.test/api/v1/threads/thread / one/mcp/auth/start",
      },
      {
        body: {
          attemptId: "attempt-1",
          callbackUrl: "https://bb.test/callback?code=one",
          outcome: "callback",
        },
        method: "POST",
        url: "http://bb.test/api/v1/threads/thread / one/mcp/auth/finish",
      },
      {
        body: { serverName: "remote tools", sessionId: "session-1" },
        method: "POST",
        url: "http://bb.test/api/v1/threads/thread / one/mcp/auth/disconnect",
      },
      {
        body: undefined,
        method: "GET",
        url: "http://bb.test/api/v1/threads/thread / one/mcp/resources",
      },
      {
        body: {
          serverName: "remote tools",
          sessionId: "session-1",
          uriTemplate: "example://{name}",
          variables: { name: "a=b" },
        },
        method: "POST",
        url: "http://bb.test/api/v1/threads/thread / one/mcp/resources/read",
      },
      {
        body: undefined,
        method: "GET",
        url: "http://bb.test/api/v1/threads/thread / one/mcp/prompts",
      },
      {
        body: {
          arguments: { optional: "" },
          name: "summarize",
          serverName: "remote tools",
          sessionId: "session-1",
        },
        method: "POST",
        url: "http://bb.test/api/v1/threads/thread / one/mcp/prompts/resolve",
      },
    ]);
  });

  it("forwards cancellation to the HTTP transport", async () => {
    const fetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        }),
    );
    const sdk = createBbSdk({
      transport: createHttpTransport({
        baseUrl: "http://bb.test",
        fetch,
        runtime: "node",
      }),
    });
    const controller = new AbortController();
    const request = sdk.threads.experimental_mcp.resources.list({
      signal: controller.signal,
      threadId: "thread-1",
    });
    controller.abort(new Error("cancelled"));
    await expect(request).rejects.toThrow("cancelled");
  });

  it("preserves typed server errors", async () => {
    const sdk = createBbSdk({
      transport: createHttpTransport({
        baseUrl: "http://bb.test",
        runtime: "node",
        fetch: async () =>
          Response.json(
            {
              code: "mcp_catalog_failed",
              message: "Could not load MCP choices.",
            },
            { status: 502 },
          ),
      }),
    });

    await expect(
      sdk.threads.experimental_mcp.prompts.list({ threadId: "thread-1" }),
    ).rejects.toThrow("Could not load MCP choices.");
  });
});
