import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, expect, it } from "vitest";
import { ApiError } from "../../src/errors.js";
import { registerMcpConfigRoutes } from "../../src/routes/mcp-config.fork.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

it("validates the typed request and preserves the file on invalid and stale writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bb-mcp-route-"));
  dirs.push(dir);
  const app = new Hono();
  app.onError((error) =>
    error instanceof ApiError
      ? error.toResponse()
      : new Response(null, { status: 500 }),
  );
  registerMcpConfigRoutes(app, { config: { dataDir: dir } });
  const get = () => app.request("/system/mcp-config");
  const put = (body: object) =>
    app.request("/system/mcp-config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const initial = await (await get()).json();
  expect(initial.sha256).toBeNull();
  expect((await put({ text: initial.text })).status).toBe(400);
  expect((await put({ text: "{", expectedSha256: null })).status).toBe(400);
  const text = '{"mcpServers": {}}\n';
  const response = await put({ text, expectedSha256: null });
  expect(response.status).toBe(200);
  const saved = await response.json();
  expect(saved.text).toBe(text);
  expect(await (await get()).json()).toEqual(saved);
  await writeFile(join(dir, "mcp.json"), "{}");
  expect((await put({ text, expectedSha256: saved.sha256 })).status).toBe(409);
  expect(await readFile(join(dir, "mcp.json"), "utf8")).toBe("{}");
});
