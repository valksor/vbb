import { describe, expect, it, vi } from "vitest";
import {
  setupCommandOutputTestEnvironment,
  collectLogLines,
  collectLogPayloads,
  runCommand,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import * as fixtures from "../helpers/command-output-fixtures.js";
import { registerStatusCommand } from "../../commands/status.js";

describe("vbb status command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerStatusCommand(program, () => "http://server");

  it("vbb status prints the context it has and fails when the server does not know it", async () => {
    vi.stubEnv("BB_PROJECT_ID", "proj-1");
    vi.stubEnv("BB_THREAD_ID", "thread-1");
    const missing = async () =>
      new Response(JSON.stringify({ code: "not_found", error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    stubServerApi({
      "v1.projects.:id.$get": vi.fn(missing),
      "v1.threads.:id.$get": vi.fn(missing),
    });

    await expect(runCommand(["status"], register)).rejects.toThrow(
      "process.exit:1",
    );

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines).toContain("Project: proj-1");
    expect(lines).toContain("Thread: thread-1");
    expect(console.error).toHaveBeenCalledWith(
      "Error: The context project proj-1 and thread thread-1 was not found on the server",
    );
  });

  it("vbb status prints environment without fetching hosts", async () => {
    vi.stubEnv("BB_PROJECT_ID", "proj-1");
    vi.stubEnv("BB_THREAD_ID", "thread-1");

    const getProject = vi.fn(async () => ({
      id: "proj-1",
      name: "Alpha",
    }));
    const getThread = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-1",
        projectId: "proj-1",
        providerId: "codex",
        environmentId: "env-1",
      }),
    );
    const getEnvironment = vi.fn(async () =>
      fixtures.makeEnvironment({
        id: "env-1",
        projectId: "proj-1",
        hostId: "host-remote",
      }),
    );
    stubServerApi({
      "v1.projects.:id.$get": getProject,
      "v1.threads.:id.$get": getThread,
      "v1.environments.:id.$get": getEnvironment,
      "v1.threads.:id.head-state.$get": vi.fn(async () => ({
        pendingTodos: null,
      })),
      "v1.threads.$get": vi.fn(async () => []),
    });

    await runCommand(["status"], register);

    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "  Environment: Working locally (env-1)",
    );
  });

  it("vbb status prints the Space line after the Thread block, and none outside a Space", async () => {
    vi.stubEnv("BB_PROJECT_ID", "proj-1");
    vi.stubEnv("BB_THREAD_ID", "thread-space-1");
    const getProject = vi.fn(async () => ({ id: "proj-1", name: "Alpha" }));
    const spaces = [
      {
        id: "spc_alpha",
        name: "Payments v2",
        brief: "",
        briefUpdatedBy: null,
        directory: "/data/spaces/spc_alpha",
        directoryRoot: null,
        directoryLocked: false,
        projectIds: [],
        archivedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    stubServerApi({
      "v1.projects.:id.$get": getProject,
      "v1.threads.:id.$get": vi.fn(async () =>
        fixtures.makeThread({
          id: "thread-space-1",
          projectId: "proj-1",
          providerId: "codex",
          spaceId: "spc_alpha",
        }),
      ),
      "v1.spaces.$get": vi.fn(async () => spaces),
      "v1.threads.:id.head-state.$get": vi.fn(async () => ({
        pendingTodos: null,
      })),
      "v1.threads.$get": vi.fn(async () => []),
    });

    await runCommand(["status"], register);

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines).toContain("Space: Payments v2 (spc_alpha)");
    expect(lines.indexOf("Space: Payments v2 (spc_alpha)")).toBeGreaterThan(
      lines.indexOf("Thread: thread-space-1"),
    );

    vi.mocked(console.log).mockClear();
    stubServerApi({
      "v1.projects.:id.$get": getProject,
      "v1.threads.:id.$get": vi.fn(async () =>
        fixtures.makeThread({
          id: "thread-space-1",
          projectId: "proj-1",
          providerId: "codex",
        }),
      ),
      "v1.threads.:id.head-state.$get": vi.fn(async () => ({
        pendingTodos: null,
      })),
      "v1.threads.$get": vi.fn(async () => []),
    });
    await runCommand(["status", "--json"], register);
    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toMatchObject({
      space: null,
    });
  });

  it("vbb status prints pinned state for pinned thread context", async () => {
    vi.stubEnv("BB_PROJECT_ID", "proj-1");
    vi.stubEnv("BB_THREAD_ID", "thread-pinned-1");

    const getProject = vi.fn(async () => ({
      id: "proj-1",
      name: "Alpha",
    }));
    const getThread = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-pinned-1",
        projectId: "proj-1",
        providerId: "codex",
        pinnedAt: 1_700_000_000_000,
      }),
    );
    stubServerApi({
      "v1.projects.:id.$get": getProject,
      "v1.threads.:id.$get": getThread,
      "v1.threads.:id.head-state.$get": vi.fn(async () => ({
        pendingTodos: null,
      })),
      "v1.threads.$get": vi.fn(async () => []),
    });

    await runCommand(["status"], register);

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines.some((line) => line.includes("Pinned:"))).toBe(true);
  });
});

describe("vbb status on a server that is not vbb", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerStatusCommand(program, () => "http://server");

  function stubHealth(body: unknown): void {
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      return new Response(
        JSON.stringify(
          url.endsWith("/health") ? body : { dataDir: "/data/bb", plugins: [] },
        ),
        { headers: { "Content-Type": "application/json" } },
      );
    });
  }

  it.each([
    ["without a product", { ok: true }],
    ["with another product", { ok: true, product: "bb" }],
  ])(
    "prints one warning line when /health reports a server %s",
    async (_name, body) => {
      stubHealth(body);

      await runCommand(["status"], register);

      expect(vi.mocked(console.error).mock.calls).toEqual([
        ["Warning: This server is not vbb (http://server)."],
      ]);
    },
  );

  it.each([
    ["a body that is not JSON", () => new Response("<html>oops</html>")],
    ["an error status", () => new Response("{}", { status: 503 })],
  ])(
    "says vbb could not confirm the server, not that it is not vbb, when /health answers with %s",
    async (_name, answer) => {
      vi.mocked(fetch).mockImplementation(async () => answer());

      await expect(runCommand(["status"], register)).rejects.toThrow(
        "process.exit:1",
      );

      const errors = vi
        .mocked(console.error)
        .mock.calls.map(([message]) => String(message));
      expect(errors[0]).toBe(
        "Warning: vbb could not confirm which server answered at http://server.",
      );
      expect(
        errors.some((message) =>
          message.startsWith(
            "Error: The vbb server at http://server did not answer:",
          ),
        ),
      ).toBe(true);
    },
  );

  it("prints no warning for a vbb server", async () => {
    stubHealth({ ok: true, product: "vbb" });

    await runCommand(["status"], register);

    expect(vi.mocked(console.error)).not.toHaveBeenCalled();
  });

  it("prints no warning when nothing answers", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("ECONNREFUSED"));

    await expect(runCommand(["status"], register)).rejects.toThrow(
      "process.exit:1",
    );

    const errors = vi
      .mocked(console.error)
      .mock.calls.map(([message]) => String(message));
    expect(errors).toEqual([
      expect.stringMatching(
        /^Error: The vbb server at http:\/\/server did not answer:/u,
      ),
    ]);
  });
});

function stubServer(plugins: Array<{ id: string; status: string }>): void {
  vi.mocked(fetch).mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = url.endsWith("/api/v1/system/config")
      ? { dataDir: "/data/bb" }
      : {
          plugins: plugins.map(({ id, status }) => ({
            id,
            status,
            statusDetail: null,
            source: `path:/plugins/${id}`,
            rootDir: `/plugins/${id}`,
            version: "1.0.0",
            provenance: "direct",
            publisherLabel: null,
            isOrphanedBuiltin: false,
            sourceDisplay: `path · /plugins/${id}`,
            sourceNotice: null,
            updateState: {},
            enabled: true,
            description: null,
            name: null,
            icon: null,
            iconUrl: null,
            handlerStats: { count: 0, totalMs: 0, maxMs: 0, errorCount: 0 },
            services: [],
            schedules: [],
            cliCommand: null,
            hasSettings: false,
            app: { hasApp: false, bundle: null },
            logoUrl: null,
            logoDarkUrl: null,
          })),
        };
    return new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json" },
    });
  });
}

describe("vbb status plugin attention", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerStatusCommand(
      program,
      () => "http://server",
      () => ({ serverUrl: "http://server" }),
    );

  it("names enabled plugins that are not running (#1915)", async () => {
    stubServer([
      { id: "notify", status: "incompatible" },
      { id: "ok", status: "running" },
    ]);

    await runCommand(["status"], register);

    expect(collectLogPayloads(vi.mocked(console.log)).join("\n")).toContain(
      "1 plugin not running (notify: incompatible). Run vbb plugin list.",
    );
  });

  it("prints no plugin line when every plugin runs", async () => {
    stubServer([{ id: "ok", status: "running" }]);

    await runCommand(["status"], register);

    expect(collectLogPayloads(vi.mocked(console.log)).join("\n")).not.toContain(
      "not running",
    );
  });
});
