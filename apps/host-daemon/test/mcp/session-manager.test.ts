import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mcpPreparedSessionSchema } from "@bb/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpSessionManager } from "../../src/mcp/session-manager.js";
import {
  mcpBinding,
  mcpScope,
  startHttpFixture,
  startSseFixture,
} from "./fixtures.js";

const paths: string[] = [];

function stdioConfig(fixture: string, pidPath: string, holdStartup = false) {
  return {
    args: ["--import", "tsx", fixture],
    command: process.execPath,
    env: {
      ...(holdStartup ? { HOLD_STARTUP: "true" } : {}),
      PID_PATH: pidPath,
    },
    type: "stdio" as const,
  };
}

async function waitForPid(path: string): Promise<number> {
  let observed = "unavailable";
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const value = (await readFile(path, "utf8")).trim();
      observed = value === "" ? "empty" : value;
      if (/^[1-9]\d*$/.test(value)) return Number(value);
    } catch {
      observed = "unavailable";
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(
    `Fixture child did not write a valid process identifier (observed: ${observed})`,
  );
}

async function expectChildExit(pid: number, timeoutMs = 1_000): Promise<void> {
  for (let elapsed = 0; elapsed < timeoutMs; elapsed += 10) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Fixture child was not reaped");
}

afterEach(async () => {
  await Promise.all(
    paths.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("McpSessionManager", () => {
  it("does not open a transport when preparation is already cancelled", async () => {
    const fixture = await startHttpFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-cancelled-"));
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "cancelled-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    const controller = new AbortController();
    controller.abort();
    try {
      await expect(
        manager.prepare(
          {
            config: {
              mcpServers: {
                fixture: {
                  headers: {},
                  oauth: null,
                  type: "http",
                  url: fixture.url,
                },
              },
            },
            contributedEnv: [],
            preparationId: binding.sessionId,
            scope,
            snapshotHash: binding.snapshotHash,
          },
          controller.signal,
        ),
      ).rejects.toThrow(
        "This MCP session is no longer active. Start a new provider session.",
      );
      expect(fixture.requestHeaders()).toEqual([]);
    } finally {
      await manager.shutdown();
      await fixture.close();
    }
  });

  it("cancels a delayed initialization and does not retain the candidate", async () => {
    const fixture = await startHttpFixture({ holdInitialization: true });
    const privateDataDir = await mkdtemp(
      join(tmpdir(), "bb-mcp-delayed-init-"),
    );
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "delayed-init-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    const controller = new AbortController();
    try {
      const preparing = manager.prepare(
        {
          config: {
            mcpServers: {
              fixture: {
                headers: {},
                oauth: null,
                type: "http",
                url: fixture.url,
              },
            },
          },
          contributedEnv: [],
          preparationId: binding.sessionId,
          scope,
          snapshotHash: binding.snapshotHash,
        },
        controller.signal,
      );
      await fixture.initializationObserved();
      controller.abort();
      fixture.releaseInitialization();
      await expect(preparing).rejects.toThrow(
        "This MCP session is no longer active. Start a new provider session.",
      );
      expect(manager.recover({ binding, scope })).toEqual({ session: null });
    } finally {
      fixture.releaseInitialization();
      await manager.shutdown();
      await fixture.close();
    }
  });

  it("disposes a candidate while initialization is delayed", async () => {
    const fixture = await startHttpFixture({ holdInitialization: true });
    const privateDataDir = await mkdtemp(
      join(tmpdir(), "bb-mcp-dispose-init-"),
    );
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "dispose-init-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    try {
      const preparing = manager.prepare(
        {
          config: {
            mcpServers: {
              fixture: {
                headers: {},
                oauth: null,
                type: "http",
                url: fixture.url,
              },
            },
          },
          contributedEnv: [],
          preparationId: binding.sessionId,
          scope,
          snapshotHash: binding.snapshotHash,
        },
        new AbortController().signal,
      );
      await fixture.initializationObserved();
      await manager.dispose({ binding, scope });
      fixture.releaseInitialization();
      await expect(preparing).rejects.toThrow(
        "This MCP session is no longer active. Start a new provider session.",
      );
    } finally {
      fixture.releaseInitialization();
      await manager.shutdown();
      await fixture.close();
    }
  });

  it("shuts down a candidate while initialization is delayed", async () => {
    const fixture = await startHttpFixture({ holdInitialization: true });
    const privateDataDir = await mkdtemp(
      join(tmpdir(), "bb-mcp-shutdown-init-"),
    );
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "shutdown-init-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    try {
      const preparing = manager.prepare(
        {
          config: {
            mcpServers: {
              fixture: {
                headers: {},
                oauth: null,
                type: "http",
                url: fixture.url,
              },
            },
          },
          contributedEnv: [],
          preparationId: binding.sessionId,
          scope,
          snapshotHash: binding.snapshotHash,
        },
        new AbortController().signal,
      );
      await fixture.initializationObserved();
      await manager.shutdown();
      fixture.releaseInitialization();
      await expect(preparing).rejects.toThrow(
        "This MCP session is no longer active. Start a new provider session.",
      );
    } finally {
      fixture.releaseInitialization();
      await fixture.close();
    }
  });

  it("discovers and calls a real stdio fixture tool after binding", async () => {
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-session-"));
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding();
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    const fixture = fileURLToPath(
      new URL("./fixture-stdio-server.ts", import.meta.url),
    );
    const prepared = await manager.prepare(
      {
        config: {
          mcpServers: {
            fixture: {
              args: ["--import", "tsx", fixture],
              command: process.execPath,
              env: {},
              type: "stdio",
            },
          },
        },
        contributedEnv: [],
        preparationId: binding.sessionId,
        scope,
        snapshotHash: binding.snapshotHash,
      },
      new AbortController().signal,
    );
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") return;
    expect(prepared.session.catalogs[0]?.tools[0]?.name).toBe("fixture-tool");
    expect(() =>
      manager.bindThread({
        binding: { ...binding, snapshotHash: "forged" },
        environmentId: scope.environmentId,
        runtimeGeneration: "runtime-forged",
        threadId: scope.threadId,
        workspacePath: scope.workspacePath,
      }),
    ).toThrow(
      "This MCP session is no longer active. Start a new provider session.",
    );
    expect(() =>
      manager.bindThread({
        binding,
        environmentId: "other-environment",
        runtimeGeneration: "runtime-mismatched",
        threadId: scope.threadId,
        workspacePath: scope.workspacePath,
      }),
    ).toThrow(
      "This MCP session is no longer active. Start a new provider session.",
    );
    manager.bindThread({
      binding,
      environmentId: scope.environmentId,
      runtimeGeneration: "runtime-1",
      threadId: scope.threadId,
      workspacePath: scope.workspacePath,
    });
    expect(manager.recover({ binding, scope }).session?.binding).toEqual(
      binding,
    );
    expect(
      manager.recover({
        binding,
        scope: mcpScope({
          threadId: "other-thread",
          workspacePath: scope.workspacePath,
        }),
      }),
    ).toEqual({ session: null });
    await expect(
      manager.callTool(
        {
          binding,
          callId: "call-1",
          arguments: {},
          scope,
          serverName: "fixture",
          toolName: "fixture-tool",
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      content: [{ text: "fixture-result", type: "text" }],
    });
    await manager.shutdown();
  });

  it("does not recover an unbound or mismatched candidate", () => {
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: "host-1",
      privateDataDir: "/tmp/bb-mcp-session-test",
    });
    expect(
      manager.recover({ binding: mcpBinding(), scope: mcpScope() }),
    ).toEqual({ session: null });
    expect(
      manager.recover({
        binding: mcpBinding(),
        scope: mcpScope({ hostId: "host-2" }),
      }),
    ).toEqual({ session: null });
  });

  it("reaps a child after preparation reaches its deadline", async () => {
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-timeout-"));
    paths.push(privateDataDir);
    const pidPath = join(privateDataDir, "timeout.pid");
    const fixture = fileURLToPath(
      new URL("./fixture-stdio-server.ts", import.meta.url),
    );
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "timeout-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    try {
      const preparing = manager.prepare(
        {
          config: {
            mcpServers: { fixture: stdioConfig(fixture, pidPath, true) },
          },
          contributedEnv: [],
          preparationId: binding.sessionId,
          scope,
          snapshotHash: binding.snapshotHash,
        },
        new AbortController().signal,
      );
      const pid = await waitForPid(pidPath);
      await expect(preparing).rejects.toThrow(
        'MCP server "fixture" did not finish initialization and discovery before the connection timeout. The turn did not start.',
      );
      await expectChildExit(pid, 5_000);
    } finally {
      await manager.shutdown();
    }
  }, 30_000);

  it("reaps an unused candidate when its lease timer expires", async () => {
    vi.useFakeTimers();
    let restoredTimers = false;
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-lease-timer-"));
    paths.push(privateDataDir);
    const pidPath = join(privateDataDir, "lease-timer.pid");
    const fixture = fileURLToPath(
      new URL("./fixture-stdio-server.ts", import.meta.url),
    );
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "lease-timer-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    try {
      await expect(
        manager.prepare(
          {
            config: { mcpServers: { fixture: stdioConfig(fixture, pidPath) } },
            contributedEnv: [],
            preparationId: binding.sessionId,
            scope,
            snapshotHash: binding.snapshotHash,
          },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ status: "ready" });
      const pid = Number(await readFile(pidPath, "utf8"));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.runAllTimersAsync();
      vi.useRealTimers();
      restoredTimers = true;
      await expectChildExit(pid);
    } finally {
      if (!restoredTimers) vi.useRealTimers();
      await manager.shutdown();
    }
  });

  it("reaps an expired unbound candidate before another preparation", async () => {
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-lease-"));
    paths.push(privateDataDir);
    const pidPath = join(privateDataDir, "lease.pid");
    const fixture = fileURLToPath(
      new URL("./fixture-stdio-server.ts", import.meta.url),
    );
    let now = 0;
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "lease-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      now: () => now,
      privateDataDir,
    });
    try {
      const first = manager.prepare(
        {
          config: {
            mcpServers: { fixture: stdioConfig(fixture, pidPath, true) },
          },
          contributedEnv: [],
          preparationId: binding.sessionId,
          scope,
          snapshotHash: binding.snapshotHash,
        },
        new AbortController().signal,
      );
      const pid = await waitForPid(pidPath);
      now = 5 * 60_000;
      await manager.prepare(
        {
          config: { mcpServers: {} },
          contributedEnv: [],
          preparationId: "lease-sweep",
          scope,
          snapshotHash: "lease-sweep",
        },
        new AbortController().signal,
      );
      await expect(first).rejects.toThrow(
        "This MCP session is no longer active. Start a new provider session.",
      );
      await expectChildExit(pid);
    } finally {
      await manager.shutdown();
    }
  });

  it("reaps a delayed candidate when the same preparation ID is replaced", async () => {
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-replace-"));
    paths.push(privateDataDir);
    const pidPath = join(privateDataDir, "replace.pid");
    const fixture = fileURLToPath(
      new URL("./fixture-stdio-server.ts", import.meta.url),
    );
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "replace-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    try {
      const first = manager.prepare(
        {
          config: {
            mcpServers: { fixture: stdioConfig(fixture, pidPath, true) },
          },
          contributedEnv: [],
          preparationId: binding.sessionId,
          scope,
          snapshotHash: binding.snapshotHash,
        },
        new AbortController().signal,
      );
      const pid = await waitForPid(pidPath);
      await expect(
        manager.prepare(
          {
            config: { mcpServers: {} },
            contributedEnv: [],
            preparationId: binding.sessionId,
            scope,
            snapshotHash: "replacement",
          },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ status: "ready" });
      await expect(first).rejects.toThrow(
        "This MCP session is no longer active. Start a new provider session.",
      );
      await expectChildExit(pid);
    } finally {
      await manager.shutdown();
    }
  });

  it("reaps a ready child during shutdown", async () => {
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-shutdown-"));
    paths.push(privateDataDir);
    const pidPath = join(privateDataDir, "shutdown.pid");
    const fixture = fileURLToPath(
      new URL("./fixture-stdio-server.ts", import.meta.url),
    );
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "shutdown-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    try {
      await manager.prepare(
        {
          config: { mcpServers: { fixture: stdioConfig(fixture, pidPath) } },
          contributedEnv: [],
          preparationId: binding.sessionId,
          scope,
          snapshotHash: binding.snapshotHash,
        },
        new AbortController().signal,
      );
      const pid = await waitForPid(pidPath);
      await manager.shutdown();
      await expectChildExit(pid);
    } finally {
      await manager.shutdown();
    }
  });

  it("reads HTTP resources and prompts before binding", async () => {
    const fixture = await startHttpFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-http-"));
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "http-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    try {
      const prepared = await manager.prepare(
        {
          config: {
            mcpServers: {
              fixture: {
                headers: { "X-Fixture-Sentinel": "configured-header" },
                oauth: null,
                type: "http",
                url: fixture.url,
              },
            },
          },
          contributedEnv: [],
          preparationId: binding.sessionId,
          scope,
          snapshotHash: binding.snapshotHash,
        },
        new AbortController().signal,
      );
      expect(prepared.status).toBe("ready");
      if (prepared.status !== "ready") return;
      expect(
        prepared.session.catalogs[0]?.tools.map((tool) => tool.name),
      ).toEqual(["fixture-tool", "fixture-tool-2"]);
      expect(
        prepared.session.catalogs[0]?.resources.map((resource) => resource.uri),
      ).toEqual(["fixture://resource", "fixture://resource-2"]);
      expect(
        prepared.session.catalogs[0]?.prompts.map((prompt) => prompt.name),
      ).toEqual(["fixture-prompt", "fixture-prompt-2"]);
      await expect(
        manager.listResources(
          { binding, scope, serverName: "fixture" },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({
        resources: [
          { uri: "fixture://resource" },
          { uri: "fixture://resource-2" },
        ],
      });
      await expect(
        manager.readResource(
          { binding, scope, serverName: "fixture", uri: "fixture://resource" },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ contents: [{ text: "fixture://resource" }] });
      await expect(
        manager.listPrompts(
          { binding, scope, serverName: "fixture" },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({
        prompts: [{ name: "fixture-prompt" }, { name: "fixture-prompt-2" }],
      });
      await expect(
        manager.getPrompt(
          {
            arguments: { subject: "fixture" },
            binding,
            name: "fixture-prompt",
            scope,
            serverName: "fixture",
          },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ messages: [{ role: "user" }] });
      manager.bindThread({
        binding,
        environmentId: scope.environmentId,
        runtimeGeneration: "runtime-http",
        threadId: scope.threadId,
        workspacePath: scope.workspacePath,
      });
      await expect(
        manager.callTool(
          {
            arguments: { literal: "${TOKEN}" },
            binding,
            callId: "literal-call",
            scope,
            serverName: "fixture",
            toolName: "fixture-tool",
          },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({
        content: [{ text: '{"literal":"${TOKEN}"}' }],
      });
      expect(
        fixture
          .requestHeaders()
          .some(
            (headers) =>
              headers.get("x-fixture-sentinel") === "configured-header",
          ),
      ).toBe(true);
    } finally {
      await manager.shutdown();
      await fixture.close();
    }
  });

  it("returns lossless HTTP tool, resource, and prompt results", async () => {
    const fixture = await startHttpFixture({ losslessResults: true });
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-lossless-"));
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "lossless-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    const signal = new AbortController().signal;
    try {
      const prepared = await manager.prepare(
        {
          config: {
            mcpServers: {
              fixture: {
                headers: {},
                oauth: null,
                type: "http",
                url: fixture.url,
              },
            },
          },
          contributedEnv: [],
          preparationId: binding.sessionId,
          scope,
          snapshotHash: binding.snapshotHash,
        },
        signal,
      );
      expect(prepared.status).toBe("ready");
      if (prepared.status !== "ready") return;
      const catalog = prepared.session.catalogs[0];
      expect(JSON.stringify(catalog?.tools[0])).toBe(
        '{"name":"fixture-tool","inputSchema":{"type":"object","properties":{"__proto__":{"type":"string","description":"  proto argument  "},"constructor":{"type":"number","minimum":1}},"__proto__":"tool-schema-proto","constructor":"tool-schema-constructor","nested":{"space":"  tool schema nested  "}},"__proto__":"tool-proto","constructor":"tool-constructor","_meta":{"nested":{"space":"  tool meta nested  "}}}',
      );
      const parsedPrepared = mcpPreparedSessionSchema.parse(prepared.session);
      expect(
        JSON.stringify(parsedPrepared.catalogs[0]?.tools[0]?.inputSchema),
      ).toBe(JSON.stringify(catalog?.tools[0]?.inputSchema));
      expect(JSON.stringify(catalog?.resources[0])).toBe(
        '{"uri":"fixture://resource","name":"fixture-resource","__proto__":"resource-proto","constructor":"resource-constructor","_meta":{"nested":{"space":"  resource catalog nested  "}}}',
      );
      expect(JSON.stringify(catalog?.resourceTemplates[0])).toBe(
        '{"name":"fixture-template","uriTemplate":"fixture://{name}","__proto__":"template-proto","constructor":"template-constructor","_meta":{"nested":{"space":"  template catalog nested  "}}}',
      );
      expect(JSON.stringify(catalog?.prompts[0])).toBe(
        '{"name":"fixture-prompt","__proto__":"prompt-proto","constructor":"prompt-constructor","_meta":{"nested":{"space":"  prompt catalog nested  "}}}',
      );
      const resource = await manager.readResource(
        { binding, scope, serverName: "fixture", uri: "fixture://resource" },
        signal,
      );
      const prompt = await manager.getPrompt(
        {
          arguments: { subject: "ignored" },
          binding,
          name: "fixture-prompt",
          scope,
          serverName: "fixture",
        },
        signal,
      );
      manager.bindThread({
        binding,
        environmentId: scope.environmentId,
        runtimeGeneration: "runtime-lossless",
        threadId: scope.threadId,
        workspacePath: scope.workspacePath,
      });
      const tool = await manager.callTool(
        {
          arguments: { subject: "ignored" },
          binding,
          callId: "lossless-call",
          scope,
          serverName: "fixture",
          toolName: "fixture-tool",
        },
        signal,
      );

      expect(JSON.stringify(tool)).toBe(
        '{"content":[{"type":"text","text":"  tool result  ","annotations":{"audience":["assistant"],"__proto__":"annotation-proto","constructor":"annotation-constructor","nested":{"space":"  annotation nested  "}},"_meta":{"__proto__":"content-meta-proto","constructor":"content-meta-constructor","nested":{"space":"  content meta nested  "}}}],"structuredContent":{"__proto__":"structured-proto","constructor":"structured-constructor","nested":{"space":"  structured nested  "}},"_meta":{"__proto__":"tool-meta-proto","constructor":"tool-meta-constructor","nested":{"space":"  tool meta nested  "}}}',
      );
      expect(JSON.stringify(resource)).toBe(
        '{"contents":[{"uri":"fixture://resource","mimeType":"text/plain","text":"  resource result  ","_meta":{"__proto__":"resource-meta-proto","constructor":"resource-meta-constructor","nested":{"space":"  resource meta nested  "}}}],"_meta":{"__proto__":"read-meta-proto","constructor":"read-meta-constructor","nested":{"space":"  read meta nested  "}}}',
      );
      expect(JSON.stringify(prompt)).toBe(
        '{"messages":[{"role":"user","content":{"type":"text","text":"  prompt result  ","annotations":{"audience":["user"],"__proto__":"prompt-annotation-proto","constructor":"prompt-annotation-constructor","nested":{"space":"  prompt annotation nested  "}},"_meta":{"__proto__":"prompt-content-meta-proto","constructor":"prompt-content-meta-constructor","nested":{"space":"  prompt content meta nested  "}}}}],"_meta":{"__proto__":"prompt-meta-proto","constructor":"prompt-meta-constructor","nested":{"space":"  prompt meta nested  "}}}',
      );
    } finally {
      await manager.shutdown();
      await fixture.close();
    }
  });

  it("keeps configured Authorization for a public endpoint without OAuth metadata", async () => {
    const fixture = await startHttpFixture({ oauthMetadata: false });
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-static-auth-"));
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "static-auth" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    try {
      await expect(
        manager.prepare(
          {
            config: {
              mcpServers: {
                fixture: {
                  headers: { Authorization: "Static fixture-token" },
                  oauth: null,
                  type: "http",
                  url: fixture.url,
                },
              },
            },
            contributedEnv: [],
            preparationId: binding.sessionId,
            scope,
            snapshotHash: binding.snapshotHash,
          },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ status: "ready" });
      expect(
        fixture
          .requestHeaders()
          .some(
            (headers) =>
              headers.get("authorization") === "Static fixture-token",
          ),
      ).toBe(true);
    } finally {
      await manager.shutdown();
      await fixture.close();
    }
  });

  it("discovers the explicit legacy SSE transport", async () => {
    const fixture = await startSseFixture();
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-sse-"));
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "sse-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    try {
      const prepared = await manager.prepare(
        {
          config: {
            mcpServers: {
              fixture: {
                headers: {},
                oauth: null,
                type: "sse",
                url: fixture.url,
              },
            },
          },
          contributedEnv: [],
          preparationId: binding.sessionId,
          scope,
          snapshotHash: binding.snapshotHash,
        },
        new AbortController().signal,
      );
      expect(prepared).toMatchObject({ status: "ready" });
    } finally {
      await manager.shutdown();
      await fixture.close();
    }
  });

  it("returns an authorization challenge for an unauthorized SSE server", async () => {
    const fixture = await startSseFixture({
      requiredAuthorization: "Bearer fixture-token",
    });
    const privateDataDir = await mkdtemp(join(tmpdir(), "bb-mcp-sse-auth-"));
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "sse-auth-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    try {
      await expect(
        manager.prepare(
          {
            config: {
              mcpServers: {
                fixture: {
                  headers: {},
                  oauth: null,
                  type: "sse",
                  url: fixture.url,
                },
              },
            },
            contributedEnv: [],
            preparationId: binding.sessionId,
            scope,
            snapshotHash: binding.snapshotHash,
          },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({
        serverName: "fixture",
        status: "authorization_required",
      });
    } finally {
      await manager.shutdown();
      await fixture.close();
    }
  });

  it("prepares resource-only and prompt-only servers", async () => {
    for (const catalog of ["resources", "prompts"] as const) {
      const fixture = await startHttpFixture({ catalog });
      const privateDataDir = await mkdtemp(
        join(tmpdir(), `bb-mcp-${catalog}-`),
      );
      paths.push(privateDataDir);
      const scope = mcpScope({ workspacePath: process.cwd() });
      const binding = mcpBinding({ sessionId: `${catalog}-session` });
      const manager = new McpSessionManager({
        effectiveEnvironment: () => ({}),
        hostId: scope.hostId,
        privateDataDir,
      });
      try {
        const prepared = await manager.prepare(
          {
            config: {
              mcpServers: {
                fixture: {
                  headers: {},
                  oauth: null,
                  type: "http",
                  url: fixture.url,
                },
              },
            },
            contributedEnv: [],
            preparationId: binding.sessionId,
            scope,
            snapshotHash: binding.snapshotHash,
          },
          new AbortController().signal,
        );
        expect(prepared).toMatchObject({ status: "ready" });
        if (prepared.status !== "ready") continue;
        expect(prepared.session.catalogs[0]?.tools).toEqual([]);
        expect(prepared.session.catalogs[0]?.resources.length).toBe(
          catalog === "resources" ? 2 : 0,
        );
        expect(prepared.session.catalogs[0]?.prompts.length).toBe(
          catalog === "prompts" ? 2 : 0,
        );
      } finally {
        await manager.shutdown();
        await fixture.close();
      }
    }
  });

  it("rejects an MCP server that repeats a catalog cursor", async () => {
    const fixture = await startHttpFixture({ repeatCursor: true });
    const privateDataDir = await mkdtemp(
      join(tmpdir(), "bb-mcp-repeated-cursor-"),
    );
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "cursor-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    try {
      await expect(
        manager.prepare(
          {
            config: {
              mcpServers: {
                fixture: {
                  headers: {},
                  oauth: null,
                  type: "http",
                  url: fixture.url,
                },
              },
            },
            contributedEnv: [],
            preparationId: binding.sessionId,
            scope,
            snapshotHash: binding.snapshotHash,
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow(
        'MCP server "fixture" could not be prepared (invalid protocol response). The turn did not start.',
      );
    } finally {
      await manager.shutdown();
      await fixture.close();
    }
  });

  it("does not replay a cancelled tool call after the server observed its side effect", async () => {
    let calls = 0;
    let observed: (() => void) | null = null;
    const observedCall = new Promise<void>((resolve) => {
      observed = resolve;
    });
    const fixture = await startHttpFixture({
      holdToolResponse: true,
      onToolCall: () => {
        calls += 1;
        observed?.();
      },
    });
    const privateDataDir = await mkdtemp(
      join(tmpdir(), "bb-mcp-unconfirmed-call-"),
    );
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "unconfirmed-call" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    try {
      await manager.prepare(
        {
          config: {
            mcpServers: {
              fixture: {
                headers: {},
                oauth: null,
                type: "http",
                url: fixture.url,
              },
            },
          },
          contributedEnv: [],
          preparationId: binding.sessionId,
          scope,
          snapshotHash: binding.snapshotHash,
        },
        new AbortController().signal,
      );
      const runtimeBinding = manager.bindThread({
        binding,
        environmentId: scope.environmentId,
        runtimeGeneration: "runtime-unconfirmed",
        threadId: scope.threadId,
        workspacePath: scope.workspacePath,
      });
      const controller = new AbortController();
      const call = manager.callTool(
        {
          arguments: {},
          binding,
          callId: "call-once",
          scope,
          serverName: "fixture",
          toolName: "fixture-tool",
        },
        controller.signal,
      );
      await expect(
        manager.callTool(
          {
            arguments: {},
            binding,
            callId: "call-once",
            scope,
            serverName: "fixture",
            toolName: "fixture-tool",
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow(
        'The outcome of MCP tool "fixture/fixture-tool" is unknown. Do not repeat the action automatically.',
      );
      await observedCall;
      manager.cancelRuntimeBinding(runtimeBinding);
      await expect(call).rejects.toThrow(
        'The outcome of MCP tool "fixture/fixture-tool" is unknown. Do not repeat the action automatically.',
      );
      await expect(
        manager.callTool(
          {
            arguments: {},
            binding,
            callId: "call-once",
            scope,
            serverName: "fixture",
            toolName: "fixture-tool",
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow(
        'The outcome of MCP tool "fixture/fixture-tool" is unknown. Do not repeat the action automatically.',
      );
      expect(calls).toBe(1);
    } finally {
      await manager.shutdown();
      await fixture.close();
    }
  });

  it("authorizes a live candidate and uses its credential on the next preparation", async () => {
    const fixture = await startHttpFixture({
      requiredAuthorization: "Bearer token-1",
    });
    const privateDataDir = await mkdtemp(
      join(tmpdir(), "bb-mcp-oauth-session-"),
    );
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "oauth-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    const signal = new AbortController().signal;
    try {
      const initial = await manager.prepare(
        {
          config: {
            mcpServers: {
              fixture: {
                headers: {},
                oauth: null,
                type: "http",
                url: fixture.url,
              },
            },
          },
          contributedEnv: [],
          preparationId: binding.sessionId,
          scope,
          snapshotHash: binding.snapshotHash,
        },
        signal,
      );
      expect(initial).toMatchObject({
        challengeId: binding.sessionId,
        serverName: "fixture",
        status: "authorization_required",
      });
      if (initial.status !== "authorization_required") return;
      await expect(
        manager.authorizationFinish(
          {
            attemptId: "attempt-live",
            binding: mcpBinding({ snapshotHash: "wrong-snapshot" }),
            code: "code",
            issuer: null,
            scope,
          },
          signal,
        ),
      ).rejects.toThrow("This MCP session is no longer active");
      await expect(
        manager.authorizationStart(
          {
            attemptId: "attempt-live",
            binding,
            challengeId: initial.challengeId,
            expiresAt: Date.now() + 10_000,
            redirectUri: "https://bb.example.test/callback",
            scope,
            serverName: "fixture",
            state: "state-live",
          },
          signal,
        ),
      ).resolves.toMatchObject({
        authorizationUrl: expect.stringContaining("/authorize"),
      });
      await manager.authorizationFinish(
        {
          attemptId: "attempt-live",
          binding,
          code: "code",
          issuer: null,
          scope,
        },
        signal,
      );
      await expect(
        manager.prepare(
          {
            config: {
              mcpServers: {
                fixture: {
                  headers: {},
                  oauth: null,
                  type: "http",
                  url: fixture.url,
                },
              },
            },
            contributedEnv: [],
            preparationId: binding.sessionId,
            scope,
            snapshotHash: binding.snapshotHash,
          },
          signal,
        ),
      ).resolves.toMatchObject({ status: "ready" });
      expect(
        fixture
          .requestHeaders()
          .some((headers) => headers.get("authorization") === "Bearer token-1"),
      ).toBe(true);
    } finally {
      await manager.shutdown();
      await fixture.close();
    }
  });

  it("uses custom protected-resource metadata and scope hints for authorization", async () => {
    const fixture = await startHttpFixture({
      requiredAuthorization: "Bearer token-1",
      requiredScope: "fixture-scope",
      resourceMetadataPath: "/metadata/custom",
    });
    const privateDataDir = await mkdtemp(
      join(tmpdir(), "bb-mcp-oauth-metadata-"),
    );
    paths.push(privateDataDir);
    const scope = mcpScope({ workspacePath: process.cwd() });
    const binding = mcpBinding({ sessionId: "metadata-session" });
    const manager = new McpSessionManager({
      effectiveEnvironment: () => ({}),
      hostId: scope.hostId,
      privateDataDir,
    });
    try {
      const prepared = await manager.prepare(
        {
          config: {
            mcpServers: {
              fixture: {
                headers: {},
                oauth: null,
                type: "http",
                url: fixture.url,
              },
            },
          },
          contributedEnv: [],
          preparationId: binding.sessionId,
          scope,
          snapshotHash: binding.snapshotHash,
        },
        new AbortController().signal,
      );
      expect(prepared.status).toBe("authorization_required");
      if (prepared.status !== "authorization_required") return;
      const started = await manager.authorizationStart(
        {
          attemptId: "metadata-attempt",
          binding,
          challengeId: prepared.challengeId,
          expiresAt: Date.now() + 10_000,
          redirectUri: "https://bb.example.test/callback",
          scope,
          serverName: "fixture",
          state: "metadata-state",
        },
        new AbortController().signal,
      );
      expect(new URL(started.authorizationUrl).searchParams.get("scope")).toBe(
        "fixture-scope",
      );
    } finally {
      await manager.shutdown();
      await fixture.close();
    }
  });
});
