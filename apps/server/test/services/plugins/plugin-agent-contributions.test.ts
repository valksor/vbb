import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setThreadExecutionOverride, type DbConnection } from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import { encodeClientTurnRequestIdNumber } from "@bb/domain";
import type { Logger } from "@bb/logger";
import { createAiServiceRegistry } from "../../../src/services/ai/ai-service-registry.js";
import {
  createPluginService,
  type PluginService,
} from "../../../src/services/plugins/plugin-service.js";
import {
  SkillTreeRegistry,
  resolveProjectSkillSourceFromContent,
  resolveSkillCatalogEntries,
} from "../../../src/services/skills/injected-skills.js";
import {
  buildExecutionOptions,
  buildThreadStartCommand,
  prepareTurnSubmitCommandPayload,
} from "../../../src/services/threads/thread-commands.js";
import { textInput } from "../../helpers/prompt-input.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../../helpers/seed.js";
import {
  createTestAppHarness,
  testLogger,
  type TestAppHarness,
} from "../../helpers/test-app.js";
import { createNoopTelemetryService } from "../../../src/services/system/telemetry.js";

const logger = testLogger as unknown as Logger;

async function writeSkill(rootPath: string, name: string): Promise<string> {
  const dir = join(rootPath, name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    [
      "---",
      `name: ${name}`,
      `description: Use ${name} in plugin skill tests.`,
      "---",
      "",
      `# ${name}`,
      "",
    ].join("\n"),
    "utf8",
  );
  return dir;
}

async function writePlugin(
  dir: string,
  options: {
    name: string;
    serverSource?: string;
    bbSkills?: string[];
    skillNames?: string[];
    skillsDirName?: string;
  },
): Promise<string> {
  const rootDir = join(dir, options.name);
  await mkdir(rootDir, { recursive: true });
  await writeFile(
    join(rootDir, "package.json"),
    JSON.stringify({
      name: options.name,
      version: "0.1.0",
      bb: {
        name: "Agent contributions fixture",
        description: "Agent contributions plugin fixture.",
        branding: { icon: "Zap" },
        server: "./server.ts",
        ...(options.bbSkills ? { skills: options.bbSkills } : {}),
      },
    }),
  );
  await writeFile(
    join(rootDir, "server.ts"),
    options.serverSource ?? "export default function plugin() {}",
  );
  for (const skillName of options.skillNames ?? []) {
    await writeSkill(
      join(rootDir, options.skillsDirName ?? "skills"),
      skillName,
    );
  }
  return rootDir;
}

describe("plugin skills tier", () => {
  let db: DbConnection;
  let workDir: string;
  let service: PluginService;

  beforeEach(async () => {
    db = createMigratedConnection();
    workDir = await mkdtemp(join(tmpdir(), "bb-plugin-skills-test-"));
    service = createPluginService({
      aiServices: createAiServiceRegistry(),
      telemetry: createNoopTelemetryService(),
      db,
      hub: {
        getDaemonSessionIdForHost: () => null,
        notifyPluginChanged: () => {},
        onWatchedTargets: () => () => {},
        notifyPluginSignal: () => 0,
        notifySystem: () => {},
      },
      logger,
      dataDir: join(workDir, "data"),
      appVersion: "0.9.0",
      loadTimeoutMs: 2000,
    });
  });

  afterEach(async () => {
    await service.stop();
    await rm(workDir, { recursive: true, force: true });
  });

  it("layers plugin skills below data-dir and project skills", async () => {
    const rootDir = await writePlugin(workDir, {
      name: "bb-plugin-skiller",
      skillNames: ["alpha", "beta", "gamma"],
    });
    await service.installPath(rootDir);

    const dataDir = join(workDir, "data");
    await writeSkill(join(dataDir, "skills"), "beta");
    const projectGamma = await writeSkill(
      join(workDir, "project-skills"),
      "gamma",
    );
    const projectGammaSource = resolveProjectSkillSourceFromContent(
      testLogger,
      {
        candidatePath: projectGamma,
        content: await readFile(join(projectGamma, "SKILL.md"), "utf8"),
        directoryName: "gamma",
      },
    );
    if (projectGammaSource === null) {
      throw new Error("Expected a project skill source");
    }

    const skillTreeRegistry = new SkillTreeRegistry();
    const entries = await resolveSkillCatalogEntries(testLogger, {
      dataDir,
      pluginSkillRoots: service.listSkillRootContributions(),
      projectSkillSources: [projectGammaSource],
      skillTreeRegistry,
    });
    const sources = entries.map((entry) => entry.runtimeSource);
    const byName = new Map(sources.map((source) => [source.name, source]));

    const alpha = byName.get("alpha");
    const beta = byName.get("beta");
    expect(alpha?.kind).toBe("tree");
    expect(beta?.kind).toBe("tree");
    if (alpha?.kind !== "tree" || beta?.kind !== "tree") {
      throw new Error("Expected server-owned tree sources");
    }
    expect(alpha.sourceType).toBe("data-dir");
    expect(
      entries.find((entry) => entry.runtimeSource.name === "alpha")?.provenance,
    ).toEqual({ kind: "plugin", pluginId: "skiller" });
    expect(beta.sourceType).toBe("data-dir");
    expect(byName.get("gamma")).toMatchObject({
      kind: "workspace-path",
      sourceRootPath: projectGamma,
    });
    expect(byName.get("gamma")?.sourceType).toBe("project");
    expect(sources).toHaveLength(byName.size);
  });

  it("manifest bb.skills relocates the convention root and the experiment gates the tier", async () => {
    const rootDir = await writePlugin(workDir, {
      name: "bb-plugin-relocated",
      bbSkills: ["./custom/*"],
      skillNames: ["relocated-skill"],
      skillsDirName: "custom",
    });
    await service.installPath(rootDir);

    expect(service.listSkillRootContributions()).toEqual([
      { pluginId: "relocated", rootPath: join(rootDir, "custom") },
    ]);
    const sources = (
      await resolveSkillCatalogEntries(testLogger, {
        dataDir: join(workDir, "data"),
        pluginSkillRoots: service.listSkillRootContributions(),
        skillTreeRegistry: new SkillTreeRegistry(),
      })
    ).map((entry) => entry.runtimeSource);
    expect(sources.map((source) => source.name)).toEqual(["relocated-skill"]);
  });
});

describe("plugin agent contributions reach thread runtime config", () => {
  let harness: TestAppHarness;
  let pluginsDir: string;

  beforeEach(async () => {
    harness = await createTestAppHarness();
    pluginsDir = await mkdtemp(join(tmpdir(), "bb-plugin-runtime-test-"));
  });

  it("isolates resolver failures and timeouts", async () => {
    const db = createMigratedConnection();
    const service = createPluginService({
      aiServices: createAiServiceRegistry(),
      telemetry: createNoopTelemetryService(),
      db,
      hub: {
        getDaemonSessionIdForHost: () => null,
        notifyPluginChanged: () => {},
        onWatchedTargets: () => () => {},
        notifyPluginSignal: () => 0,
        notifySystem: () => {},
      },
      logger,
      dataDir: join(pluginsDir, "timeout-data"),
      appVersion: "0.9.0",
      loadTimeoutMs: 2_000,
      providerEnvResolveTimeoutMs: 10,
    });
    try {
      const root = await writePlugin(pluginsDir, {
        name: "bb-plugin-env-failures",
        serverSource: `
          export default function plugin(bb) {
            bb.providers.experimental_contributeEnv("codex", () => {
              throw new Error("resolver exploded");
            });
            bb.providers.experimental_contributeEnv("claude-code", () => new Promise(() => {}));
          }
        `,
      });
      await service.installPath(root);
      const context = {
        threadId: "thread-timeout",
        projectId: "project-timeout",
        hostId: "host-timeout",
      };

      await expect(
        service.resolveProviderEnv({ providerId: "codex", context }),
      ).resolves.toEqual({ entries: [] });
      await expect(
        service.resolveProviderEnv({ providerId: "claude-code", context }),
      ).resolves.toEqual({ entries: [] });
    } finally {
      await service.stop();
    }
  });

  it("isolates asynchronous configuration failures while preserving another plugin's selection", async () => {
    const db = createMigratedConnection();
    const service = createPluginService({
      aiServices: createAiServiceRegistry(),
      telemetry: createNoopTelemetryService(),
      db,
      hub: {
        getDaemonSessionIdForHost: () => null,
        notifyPluginChanged: () => {},
        onWatchedTargets: () => () => {},
        notifyPluginSignal: () => 0,
        notifySystem: () => {},
      },
      logger,
      dataDir: join(pluginsDir, "async-config-data"),
      appVersion: "0.9.0",
      loadTimeoutMs: 2_000,
      providerEnvResolveTimeoutMs: 10,
    });
    try {
      const accepted = await writePlugin(pluginsDir, {
        name: "bb-plugin-async-accepted",
        serverSource: `
          export default function plugin(bb) {
            bb.agents.registerTool({
              name: "accepted_async_tool",
              description: "Accepted asynchronous tool",
              parameters: { type: "object" },
              execute: () => "accepted",
            });
            bb.agents.experimental_configureAsync(async () => ({
              tools: ["accepted_async_tool"],
              skills: [],
              instructions: "Accepted asynchronous instructions",
            }));
          }
        `,
      });
      const rejected = await writePlugin(pluginsDir, {
        name: "bb-plugin-async-rejected",
        serverSource: `
          export default function plugin(bb) {
            bb.agents.registerTool({
              name: "rejected_async_tool",
              description: "Rejected asynchronous tool",
              parameters: { type: "object" },
              execute: () => "rejected",
            });
            bb.agents.experimental_configureAsync(async () => {
              throw new Error("rejected selection");
            });
          }
        `,
      });
      const timedOut = await writePlugin(pluginsDir, {
        name: "bb-plugin-async-timeout",
        serverSource: `
          export default function plugin(bb) {
            bb.agents.registerTool({
              name: "timed_out_async_tool",
              description: "Timed out asynchronous tool",
              parameters: { type: "object" },
              execute: () => "timed out",
            });
            bb.agents.experimental_configureAsync(() => new Promise(() => {}));
          }
        `,
      });
      const invalid = await writePlugin(pluginsDir, {
        name: "bb-plugin-async-invalid",
        serverSource: `
          export default function plugin(bb) {
            bb.agents.registerTool({
              name: "invalid_async_tool",
              description: "Invalid asynchronous tool",
              parameters: { type: "object" },
              execute: () => "invalid",
            });
            bb.agents.experimental_configureAsync(async () => ({
              tools: "invalid",
              skills: [],
            }));
          }
        `,
      });
      await service.installPath(accepted);
      await service.installPath(rejected);
      await service.installPath(timedOut);
      await service.installPath(invalid);

      const resolved = await service.resolveAgentConfiguration({
        context: {
          thread: {
            id: "thread-async-config",
            title: "Async config",
            parentThreadId: null,
            sourceThreadId: null,
          },
          project: {
            id: "project-async-config",
            kind: "standard",
            name: "Async config",
            gitRemoteUrl: null,
          },
          environment: {
            id: "environment-async-config",
            name: null,
            path: null,
            branchName: null,
            workspaceProvisionType: null,
          },
          host: { id: "host-async-config", name: "Async config" },
          provider: {
            id: "codex",
            model: "current-turn-model",
            capabilities: { supportsNativeUserQuestion: false },
          },
          origin: { kind: null, pluginId: null },
        },
        skillIdsByPlugin: new Map(),
      });

      expect(resolved.tools.map((tool) => tool.tool.name)).toEqual([
        "accepted_async_tool",
      ]);
      expect(resolved.dynamicInstructions).toEqual([
        {
          pluginId: "async-accepted",
          text: "Accepted asynchronous instructions",
        },
      ]);
      expect(resolved.selectedSkillIdsByPlugin.get("async-rejected")).toEqual(
        new Set(),
      );
      expect(resolved.selectedSkillIdsByPlugin.get("async-timeout")).toEqual(
        new Set(),
      );
      expect(resolved.selectedSkillIdsByPlugin.get("async-invalid")).toEqual(
        new Set(),
      );
    } finally {
      await service.stop();
    }
  });

  it("keeps an in-flight asynchronous configuration result through reload", async () => {
    const db = createMigratedConnection();
    const service = createPluginService({
      aiServices: createAiServiceRegistry(),
      telemetry: createNoopTelemetryService(),
      db,
      hub: {
        getDaemonSessionIdForHost: () => null,
        notifyPluginChanged: () => {},
        onWatchedTargets: () => () => {},
        notifyPluginSignal: () => 0,
        notifySystem: () => {},
      },
      logger,
      dataDir: join(pluginsDir, "async-config-reload-data"),
      appVersion: "0.9.0",
      loadTimeoutMs: 2_000,
    });
    let enter: (() => void) | undefined;
    let release: (() => void) | undefined;
    let dispose: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const disposed = new Promise<void>((resolve) => {
      dispose = resolve;
    });
    const globals = globalThis as Record<string, unknown>;
    globals.__asyncConfigureEntered = enter;
    globals.__asyncConfigureGate = gate;
    globals.__asyncConfigureDisposed = dispose;
    try {
      const root = await writePlugin(pluginsDir, {
        name: "bb-plugin-async-reload",
        serverSource: `
          export default function plugin(bb) {
            bb.agents.registerTool({
              name: "retired_async_tool",
              description: "Retired asynchronous tool",
              parameters: { type: "object" },
              execute: () => "retired",
            });
            bb.agents.experimental_configureAsync(async () => {
              (globalThis as any).__asyncConfigureEntered();
              await (globalThis as any).__asyncConfigureGate;
              return { tools: ["retired_async_tool"], skills: [] };
            });
            bb.onDispose(() => (globalThis as any).__asyncConfigureDisposed());
          }
        `,
      });
      await service.installPath(root);

      const resolving = service.resolveAgentConfiguration({
        context: {
          thread: {
            id: "thread-async-reload",
            title: "Async reload",
            parentThreadId: null,
            sourceThreadId: null,
          },
          project: {
            id: "project-async-reload",
            kind: "standard",
            name: "Async reload",
            gitRemoteUrl: null,
          },
          environment: {
            id: "environment-async-reload",
            name: null,
            path: null,
            branchName: null,
            workspaceProvisionType: null,
          },
          host: { id: "host-async-reload", name: "Async reload" },
          provider: {
            id: "codex",
            model: "current-turn-model",
            capabilities: { supportsNativeUserQuestion: false },
          },
          origin: { kind: null, pluginId: null },
        },
        skillIdsByPlugin: new Map(),
      });
      await entered;
      const reloading = service.reload("async-reload");
      await disposed;
      release?.();
      await reloading;

      await expect(resolving).resolves.toMatchObject({
        tools: [expect.objectContaining({ pluginId: "async-reload" })],
        dynamicInstructions: [],
      });
    } finally {
      delete globals.__asyncConfigureEntered;
      delete globals.__asyncConfigureGate;
      delete globals.__asyncConfigureDisposed;
      await service.stop();
    }
  });

  afterEach(async () => {
    await harness.pluginService.stop();
    await harness.cleanup();
    await rm(pluginsDir, { recursive: true, force: true });
  });

  it("plugin skills reach the thread.start command and update after reload", async () => {
    const rootDir = await writePlugin(pluginsDir, {
      name: "bb-plugin-ctxdemo",
      skillNames: ["ctx-skill"],
      serverSource: `
        export default function plugin() {}
      `,
    });
    const entry = await harness.pluginService.installPath(rootDir);
    expect(entry.status).toBe("running");

    const { host } = seedHostSession(harness.deps, {
      id: "host-plugin-agent-contributions",
    });
    const { project } = seedProjectWithSource(harness.deps, {
      hostId: host.id,
    });
    const environment = seedEnvironment(harness.deps, {
      hostId: host.id,
      projectId: project.id,
      path: join(harness.config.dataDir, "plugin-agent-workspace"),
    });
    const thread = seedThread(harness.deps, {
      projectId: project.id,
      environmentId: environment.id,
      providerId: "codex",
    });
    const execution = await buildExecutionOptions(
      harness.deps,
      { model: "gpt-5" },
      { threadId: thread.id },
    );
    const buildCommand = (requestValue: number) =>
      buildThreadStartCommand(harness.deps, {
        environment,
        execution,
        fork: null,
        permissionEscalation: "ask",
        input: textInput("hello"),
        projectId: project.id,
        providerId: "codex",
        requestId: encodeClientTurnRequestIdNumber({ value: requestValue }),
        syncGeneratedTitle: false,
        thread,
      });

    const command = await buildCommand(1);
    expect(command.injectedSkillSources).toContainEqual(
      expect.objectContaining({
        kind: "tree",
        name: "ctx-skill",
        entryPath: "SKILL.md",
      }),
    );
    await writeSkill(join(rootDir, "skills"), "late-skill");
    await harness.pluginService.reload("ctxdemo");
    const reloaded = await buildCommand(2);
    expect(
      reloaded.injectedSkillSources.map((source) => source.name),
    ).toContain("late-skill");
  });

  it("resolves provider environment per command and keeps the first plugin on conflicts", async () => {
    const firstRoot = await writePlugin(pluginsDir, {
      name: "bb-plugin-env-first",
      serverSource: `
        export default function plugin(bb) {
          bb.providers.experimental_contributeEnv("codex", (context) => [
            {
              name: "PLUGIN_CONTEXT",
              value: context.threadId + ":" + context.projectId + ":" + context.hostId,
              reason: "Expose resolution context",
            },
            {
              name: "PLUGIN_TARGET",
              value: context.experimental_runtimeTarget
                ? JSON.stringify(context.experimental_runtimeTarget)
                : "threadless",
              reason: "Expose runtime target",
            },
            {
              name: "SHARED_TOKEN",
              value: "first",
              reason: "First registration wins",
            },
          ]);
        }
      `,
    });
    const secondRoot = await writePlugin(pluginsDir, {
      name: "bb-plugin-env-second",
      serverSource: `
        export default function plugin(bb) {
          bb.providers.experimental_contributeEnv("codex", () => [
            {
              name: "SHARED_TOKEN",
              value: "second",
              reason: "Conflicting registration",
            },
            {
              name: "PLUGIN_PROXY_URL",
              value: { serverPath: "/plugins/env-second/proxy" },
              reason: "Use the server auth proxy",
            },
          ]);
        }
      `,
    });
    await harness.pluginService.installPath(firstRoot);
    await harness.pluginService.installPath(secondRoot);

    const { host } = seedHostSession(harness.deps, {
      id: "host-provider-env",
    });
    const { project } = seedProjectWithSource(harness.deps, {
      hostId: host.id,
    });
    const environment = seedEnvironment(harness.deps, {
      hostId: host.id,
      projectId: project.id,
      path: join(harness.config.dataDir, "provider-env-workspace"),
    });
    const thread = seedThread(harness.deps, {
      projectId: project.id,
      environmentId: environment.id,
      providerId: "codex",
    });
    setThreadExecutionOverride(harness.db, {
      threadId: thread.id,
      modelOverride: "saved-thread-model",
    });
    const execution = await buildExecutionOptions(
      harness.deps,
      { model: "gpt-5" },
      { threadId: thread.id },
    );
    const command = await buildThreadStartCommand(harness.deps, {
      environment,
      execution,
      fork: null,
      permissionEscalation: "ask",
      input: textInput("hello"),
      projectId: project.id,
      providerId: "codex",
      requestId: encodeClientTurnRequestIdNumber({ value: 3 }),
      syncGeneratedTitle: false,
      thread,
    });

    expect(command.contributedEnv).toEqual([
      {
        name: "PLUGIN_CONTEXT",
        value: `${thread.id}:${project.id}:${host.id}`,
        reason: "Expose resolution context",
        source: { plugin: "env-first" },
      },
      {
        name: "PLUGIN_TARGET",
        value: JSON.stringify({
          provider: { id: "codex", model: "gpt-5" },
          thread: {
            id: thread.id,
            title: thread.title,
            parentThreadId: null,
          },
          project: { id: project.id, name: project.name },
          environment: { id: environment.id, path: environment.path },
        }),
        reason: "Expose runtime target",
        source: { plugin: "env-first" },
      },
      {
        name: "SHARED_TOKEN",
        value: "first",
        reason: "First registration wins",
        source: { plugin: "env-first" },
      },
      {
        name: "PLUGIN_PROXY_URL",
        value: { serverPath: "/plugins/env-second/proxy" },
        reason: "Use the server auth proxy",
        source: { plugin: "env-second" },
      },
    ]);
    const targetEntry = command.contributedEnv.find(
      (entry) => entry.name === "PLUGIN_TARGET",
    );
    expect(JSON.parse(String(targetEntry?.value))).toEqual({
      provider: { id: "codex", model: "gpt-5" },
      thread: {
        id: thread.id,
        title: thread.title,
        parentThreadId: null,
      },
      project: { id: project.id, name: project.name },
      environment: { id: environment.id, path: environment.path },
    });

    const submit = await prepareTurnSubmitCommandPayload(harness.deps, {
      environment,
      execution,
      permissionEscalation: "ask",
      input: textInput("continue"),
      providerThreadId: "provider-thread-env",
      target: { mode: "start" },
      thread,
    });
    expect(submit.resumeContext.contributedEnv).toEqual(command.contributedEnv);

    const threadless = await harness.pluginService.resolveProviderEnv({
      providerId: "codex",
      context: {
        threadId: null,
        projectId: null,
        hostId: host.id,
      },
    });
    expect(
      threadless.entries.find((entry) => entry.name === "PLUGIN_TARGET"),
    ).toMatchObject({
      value: "threadless",
      source: { plugin: "env-first" },
    });
  });
});
