import {
  getProjectExecutionDefaults,
  getThreadStartupContext,
  updateHost,
  upsertProjectExecutionDefaults,
} from "@bb/db";
import type { PermissionMode } from "@bb/domain";
import { threadSchema } from "@bb/domain";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { buildExecutionOptions } from "../../src/services/threads/thread-commands.js";
import { createThreadFromRequest } from "../../src/services/threads/thread-create.js";
import { resolveExistingThreadPermissionMode } from "../../src/services/threads/thread-execution-plan.js";
import { availableModelFixture } from "../helpers/available-models.js";
import { waitForQueuedCommand } from "../helpers/commands.js";
import { readJson } from "../helpers/json.js";
import { textInput } from "../helpers/prompt-input.js";
import { installFakeGitWorktreeProvider } from "../helpers/environment-provider.js";
import { configuredAcpProvider } from "../helpers/provider-registry.js";
import { seedModelCatalog } from "../helpers/provider-model-catalogs.js";
import {
  seedEnvironment,
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
  seedQueuedMessage,
  seedThread,
  seedThreadRuntimeState,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const FAR_FUTURE = () => Date.now() + 7 * 24 * 60 * 60 * 1000;

interface SendFixtureArgs {
  parentThreadId?: string | null;
  projectMode?: PermissionMode | null;
  providerId?: string;
}

function seedSendFixture(harness: TestAppHarness, args: SendFixtureArgs = {}) {
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
  });
  const thread = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    providerId: args.providerId ?? "codex",
    parentThreadId: args.parentThreadId ?? null,
  });
  seedThreadRuntimeState(harness.deps, {
    threadId: thread.id,
    environmentId: environment.id,
    providerThreadId: "session-1",
    model: "gpt-5",
    permissionMode: "auto",
  });
  if (args.projectMode !== undefined && args.projectMode !== null) {
    upsertProjectExecutionDefaults(harness.db, {
      projectId: project.id,
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "medium",
      permissionMode: args.projectMode,
      serviceTier: "default",
    });
  }
  return { environment, host, project, thread };
}

async function postSend(
  harness: TestAppHarness,
  threadId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return harness.app.request(`/api/v1/threads/${threadId}/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      input: textInput("remember the mode"),
      mode: "queue-if-active",
      sendAt: FAR_FUTURE(),
      ...body,
    }),
  });
}

function recordedStartExecution(harness: TestAppHarness, threadId: string) {
  const stored = getThreadStartupContext(harness.db, threadId);
  if (stored === null) throw new Error("thread has no startup context");
  return z
    .object({
      request: z.object({
        execution: z.object({ permissionMode: z.string() }),
      }),
    })
    .parse(JSON.parse(stored)).request.execution;
}

function savedMode(harness: TestAppHarness, projectId: string) {
  return getProjectExecutionDefaults(harness.db, { projectId })?.permissionMode;
}

describe("remembering the permission mode from a send", () => {
  it("keeps the mode chosen mid-thread for the next thread, on another provider too", async () => {
    await withTestHarness(async (harness) => {
      installFakeGitWorktreeProvider();
      const { host } = seedHostSession(harness.deps);
      seedPrimaryHost(harness.deps, host.id);
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/remember-sequence",
      });
      await seedModelCatalog(harness, {
        hostId: host.id,
        providerId: "codex",
        models: [availableModelFixture({ model: "gpt-5" })],
      });
      await seedModelCatalog(harness, {
        hostId: host.id,
        providerId: "claude-code",
        models: [availableModelFixture({ model: "claude-opus" })],
      });
      const environment = {
        type: "host",
        hostId: host.id,
        workspace: {
          type: "managed-worktree",
          baseBranch: { kind: "default" },
        },
      };

      const created = await harness.app.request("/api/v1/threads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          origin: "app",
          projectId: project.id,
          providerId: "codex",
          model: "gpt-5",
          permissionMode: "auto",
          input: textInput("first thread"),
          environment,
        }),
      });
      expect(created.status, await created.clone().text()).toBe(201);
      const first = threadSchema.parse(await readJson(created));
      expect(savedMode(harness, project.id)).toBe("auto");

      const followUp = await postSend(harness, first.id, {
        permissionMode: "full",
        rememberPermissionMode: true,
      });
      expect(followUp.status, await followUp.clone().text()).toBe(200);
      expect(savedMode(harness, project.id)).toBe("full");

      const second = await harness.app.request("/api/v1/threads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          origin: "cli",
          projectId: project.id,
          providerId: "claude-code",
          model: "claude-opus",
          input: textInput("second thread"),
          environment,
        }),
      });
      expect(second.status, await second.clone().text()).toBe(201);
      const secondThread = threadSchema.parse(await readJson(second));
      expect(secondThread.providerId).toBe("claude-code");
      expect(
        recordedStartExecution(harness, secondThread.id).permissionMode,
      ).toBe("full");
    });
  });

  it("saves from a CLI-style send with no sender, queued or not", async () => {
    await withTestHarness(async (harness) => {
      const { project, thread } = seedSendFixture(harness, {
        projectMode: "auto",
      });
      const notifyProject = vi.spyOn(harness.hub, "notifyProject");

      const response = await postSend(harness, thread.id, {
        permissionMode: "full",
        rememberPermissionMode: true,
      });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await readJson(response)).toMatchObject({ delivery: "queued" });
      expect(savedMode(harness, project.id)).toBe("full");
      expect(notifyProject).toHaveBeenCalledWith(project.id, [
        "project-updated",
      ]);
    });
  });

  it("inserts a row from the thread's execution when the project has none", async () => {
    await withTestHarness(async (harness) => {
      const { project, thread } = seedSendFixture(harness);

      const response = await postSend(harness, thread.id, {
        permissionMode: "full",
        rememberPermissionMode: true,
      });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(
        getProjectExecutionDefaults(harness.db, { projectId: project.id }),
      ).toMatchObject({
        providerId: "codex",
        model: "gpt-5",
        permissionMode: "full",
      });
    });
  });

  it("does not save without the field", async () => {
    await withTestHarness(async (harness) => {
      const { project, thread } = seedSendFixture(harness, {
        projectMode: "auto",
      });
      const notifyProject = vi.spyOn(harness.hub, "notifyProject");

      const response = await postSend(harness, thread.id, {
        permissionMode: "full",
      });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(savedMode(harness, project.id)).toBe("auto");
      expect(notifyProject).not.toHaveBeenCalledWith(project.id, [
        "project-updated",
      ]);
    });
  });

  it("does not save when the send names no permission mode", async () => {
    await withTestHarness(async (harness) => {
      const { project, thread } = seedSendFixture(harness, {
        projectMode: "auto",
      });

      const response = await postSend(harness, thread.id, {
        rememberPermissionMode: true,
      });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(savedMode(harness, project.id)).toBe("auto");
    });
  });

  it("does not save from an agent send that carries a sender", async () => {
    await withTestHarness(async (harness) => {
      const { environment, project, thread } = seedSendFixture(harness, {
        projectMode: "auto",
      });
      const sender = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });

      const response = await postSend(harness, thread.id, {
        permissionMode: "full",
        rememberPermissionMode: true,
        senderThreadId: sender.id,
      });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(savedMode(harness, project.id)).toBe("auto");
    });
  });

  it("does not save when the permission mode input is not explicit", async () => {
    await withTestHarness(async (harness) => {
      const { project, thread } = seedSendFixture(harness, {
        projectMode: "auto",
      });

      const response = await postSend(harness, thread.id, {
        permissionMode: "full",
        rememberPermissionMode: true,
        executionInputSources: { permissionMode: "client-preference" },
      });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(savedMode(harness, project.id)).toBe("auto");
    });
  });

  it("does not save from a plugin send", async () => {
    await withTestHarness(async (harness) => {
      const { project, thread } = seedSendFixture(harness, {
        projectMode: "auto",
      });

      const response = await postSend(harness, thread.id, {
        permissionMode: "full",
        rememberPermissionMode: true,
        originPluginId: "automations",
      });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(savedMode(harness, project.id)).toBe("auto");
    });
  });

  it("does not save from a child thread", async () => {
    await withTestHarness(async (harness) => {
      const parent = seedSendFixture(harness, { projectMode: "auto" });
      const child = seedThread(harness.deps, {
        projectId: parent.project.id,
        environmentId: parent.environment.id,
        parentThreadId: parent.thread.id,
      });
      seedThreadRuntimeState(harness.deps, {
        threadId: child.id,
        environmentId: parent.environment.id,
        providerThreadId: "session-child",
        model: "gpt-5",
        permissionMode: "auto",
      });

      const response = await postSend(harness, child.id, {
        permissionMode: "full",
        rememberPermissionMode: true,
      });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(savedMode(harness, parent.project.id)).toBe("auto");
    });
  });

  it("does not save from a thread that was started in a reused environment", async () => {
    await withTestHarness(async (harness) => {
      const { environment, project } = seedSendFixture(harness, {
        projectMode: "auto",
      });
      await seedModelCatalog(harness, {
        hostId: environment.hostId,
        providerId: "codex",
        models: [availableModelFixture({ model: "gpt-5" })],
      });
      const reused = await createThreadFromRequest(harness.deps, {
        projectId: project.id,
        environment: { type: "reuse", environmentId: environment.id },
        input: textInput("reuse the checkout"),
        origin: "cli",
        startedOnBehalfOf: null,
        providerId: "codex",
        model: "gpt-5",
      });

      const response = await postSend(harness, reused.id, {
        permissionMode: "full",
        rememberPermissionMode: true,
      });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(savedMode(harness, project.id)).toBe("auto");
    });
  });

  it("does not save when a queued message is edited", async () => {
    await withTestHarness(async (harness) => {
      const { project, thread } = seedSendFixture(harness, {
        projectMode: "auto",
      });
      const queued = seedQueuedMessage(harness.deps, {
        threadId: thread.id,
        content: textInput("queued"),
        sendAt: FAR_FUTURE(),
        waitingOn: { kind: "time" },
      });

      const response = await harness.app.request(
        `/api/v1/threads/${thread.id}/queued-messages/${queued.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedUpdatedAt: queued.updatedAt,
            permissionMode: "full",
          }),
        },
      );

      expect(response.status, await response.clone().text()).toBe(200);
      expect(savedMode(harness, project.id)).toBe("auto");
    });
  });

  it("leaves the row alone when the requested mode is unsupported by the provider", async () => {
    await withTestHarness(async (harness) => {
      const { project, thread } = seedSendFixture(harness, {
        projectMode: "auto",
        providerId: "pi",
      });

      const response = await postSend(harness, thread.id, {
        permissionMode: "accept-edits",
        rememberPermissionMode: true,
      });

      expect(response.status).toBe(400);
      expect(savedMode(harness, project.id)).toBe("auto");
    });
  });
});

describe("permission mode defaults for new and existing threads", () => {
  it("shows a project with no saved mode as full for a new thread", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps);
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/remember-no-row",
      });
      seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/remember-no-row",
      });
      await seedModelCatalog(harness, {
        hostId: host.id,
        providerId: "codex",
        models: [availableModelFixture({ model: "gpt-5" })],
      });

      const created = await harness.app.request("/api/v1/threads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          origin: "cli",
          projectId: project.id,
          providerId: "codex",
          model: "gpt-5",
          input: textInput("no saved mode"),
          environment: {
            type: "host",
            hostId: host.id,
            workspace: { type: "unmanaged", path: null },
          },
        }),
      });
      const thread = threadSchema.parse(await readJson(created));
      const start = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.start" && command.threadId === thread.id,
      );
      if (start.command.type !== "thread.start") {
        throw new Error("Expected thread.start command");
      }
      expect(start.command.options.permissionMode).toBe("full");
    });
  });

  it("keeps the provider-match fallback for an existing thread with no recorded execution", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps);
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      upsertProjectExecutionDefaults(harness.db, {
        projectId: project.id,
        providerId: "claude-code",
        model: "claude-opus",
        reasoningLevel: "medium",
        permissionMode: "full",
        serviceTier: "default",
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "codex",
      });

      expect(resolveExistingThreadPermissionMode(harness.deps, thread.id)).toBe(
        "full",
      );
    });
  });

  it("steps an unsupported saved mode down to the provider's nearest lower mode", async () => {
    const acp = await configuredAcpProvider({
      id: "remember-agent",
      displayName: "Remember Agent",
      command: "remember-agent",
      args: ["acp"],
    });
    await withTestHarness({ extraProviders: [acp] }, async (harness) => {
      const { host } = seedHostSession(harness.deps);
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: acp.declaration.id,
      });

      const execution = await buildExecutionOptions(
        harness.deps,
        { model: "any-model" },
        { threadId: thread.id, defaultPermissionMode: "auto" },
      );

      expect(execution.permissionMode).toBe("accept-edits");
    });
  });

  it("still clamps a saved mode to the machine's permission ceiling at runtime", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps);
      updateHost(harness.db, harness.hub, host.id, {
        maxPermissionMode: "accept-edits",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "codex",
      });

      const execution = await buildExecutionOptions(
        harness.deps,
        { model: "gpt-5" },
        { threadId: thread.id, defaultPermissionMode: "full" },
      );

      expect(execution.permissionMode).toBe("accept-edits");
    });
  });
});
