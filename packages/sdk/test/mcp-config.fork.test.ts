import { expect, it, vi } from "vitest";
import { createBrowserBbSdk } from "../src/browser.js";

it("uses the shared MCP configuration endpoints", async () => {
  const result = {
    text: '{"mcpServers":{}}',
    sha256: null,
    validationError: null,
  };
  const fetcher = vi.fn(
    async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json(result),
  );
  const sdk = createBrowserBbSdk({
    baseUrl: "http://example.test",
    fetch: fetcher,
  });
  expect(await sdk.system.getMcpConfig()).toEqual(result);
  expect(
    await sdk.system.updateMcpConfig({
      text: result.text,
      expectedSha256: null,
    }),
  ).toEqual(result);
  expect(String(fetcher.mock.calls[0]?.[0])).toBe(
    "http://example.test/api/v1/system/mcp-config",
  );
  expect(String(fetcher.mock.calls[1]?.[0])).toBe(
    "http://example.test/api/v1/system/mcp-config",
  );
  const init = fetcher.mock.calls[1]?.[1];
  expect(init?.method).toBe("PUT");
  expect(JSON.parse(String(init?.body))).toEqual({
    text: result.text,
    expectedSha256: null,
  });
});

it("forwards abort signals for MCP configuration reads and updates", async () => {
  const fetcher = vi.fn(
    async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ text: "{}", sha256: null, validationError: null }),
  );
  const sdk = createBrowserBbSdk({
    baseUrl: "http://example.test",
    fetch: fetcher,
  });
  const readController = new AbortController();
  const updateController = new AbortController();
  await sdk.system.getMcpConfig({ signal: readController.signal });
  await sdk.system.updateMcpConfig({
    text: "{}",
    expectedSha256: null,
    signal: updateController.signal,
  });
  expect(fetcher.mock.calls[0]?.[1]?.signal).toBe(readController.signal);
  const init = fetcher.mock.calls[1]?.[1];
  expect(init?.signal).toBe(updateController.signal);
  expect(JSON.parse(String(init?.body))).toEqual({
    text: "{}",
    expectedSha256: null,
  });
});
