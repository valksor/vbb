import { describe, expect, it } from "vitest";
import { createBbSdk } from "../src/core.js";
import type { FetchImplementation } from "../src/response.js";
import { createHttpTransport } from "../src/transport-http.js";

const installedPlugin = {
  id: "tasks-fork",
  source: "git:https://github.com/lettland/bb-plugins.git@abc",
  rootDir: "/tmp/tasks-fork",
  version: "0.1.0",
  provenance: "direct",
  isOrphanedBuiltin: false,
  sourceDisplay: "git",
  sourceNotice: null,
  updateState: {},
  enabled: false,
  description: null,
  name: "Tasks",
  icon: null,
  iconUrl: null,
  status: "disabled",
  statusDetail: null,
  handlerStats: { count: 0, totalMs: 0, maxMs: 0, errorCount: 0 },
  services: [],
  schedules: [],
  cliCommand: null,
  capabilities: [],
  hasSettings: false,
  app: { hasApp: false, bundle: null },
  logoUrl: null,
  logoDarkUrl: null,
};

function createSdk(): {
  bodies: unknown[];
  sdk: ReturnType<typeof createBbSdk>;
} {
  const bodies: unknown[] = [];
  const fetch: FetchImplementation = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ ok: true, plugin: installedPlugin }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    bodies,
    sdk: createBbSdk({
      transport: createHttpTransport({
        baseUrl: "http://bb.test",
        fetch,
        runtime: "node",
      }),
    }),
  };
}

describe("plugin install enabled option", () => {
  it("sends enabled and returns the resulting enabled state", async () => {
    const { bodies, sdk } = createSdk();

    const plugin = await sdk.plugins.install({
      source: "git:github.com/lettland/bb-plugins@abc",
      plugin: "tasks-fork",
      enabled: false,
    });

    expect(bodies).toEqual([
      {
        source: "git:github.com/lettland/bb-plugins@abc",
        selection: { kind: "entry", name: "tasks-fork" },
        enabled: false,
      },
    ]);
    expect(plugin.enabled).toBe(false);
  });

  it("omits enabled when it is not given", async () => {
    const { bodies, sdk } = createSdk();

    await sdk.plugins.install({ source: "path:/tmp/tasks-fork" });

    expect(bodies).toEqual([{ source: "path:/tmp/tasks-fork" }]);
  });
});
