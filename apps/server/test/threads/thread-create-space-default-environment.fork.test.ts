import {
  createSpace,
  ensurePersonalProject,
  getEnvironment,
  getPreparingEnvironment,
  getThread,
} from "@bb/db";
import { PERSONAL_PROJECT_ID } from "@bb/domain";
import { validatePluginEnvironmentProviderDeclaration } from "@get-bb/plugin-sdk/internal/host-policy";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { PluginEnvironmentProviderRecord } from "../../src/services/plugins/plugin-environment-provider-registry.js";
import { createThreadFromRequest } from "../../src/services/threads/thread-create.js";
import {
  defaultEnvironmentProviderRecords,
  installFakeEnvironmentProvider,
} from "../helpers/environment-provider.js";
import { providerOperations } from "../helpers/provider-decisions.js";
import { textInput } from "../helpers/prompt-input.js";
import {
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

function personalWorkspaceRecord(): PluginEnvironmentProviderRecord {
  return {
    pluginId: "environment-personal-workspace",
    provider: validatePluginEnvironmentProviderDeclaration({
      id: "personal-workspace",
      displayName: "Personal workspace",
      description: "Prepare a workspace for this thread.",
      icon: "Folder",
      requires: {
        projectCheckout: false,
        gitCheckout: false,
        gitRemote: false,
        projectless: true,
      },
      ...providerOperations(() => ({
        action: "wait",
        reason: "Preparing personal workspace",
      })),
    }),
  };
}

function installProviders() {
  return installFakeEnvironmentProvider({
    id: "space-workspace",
    pluginId: "environment-space-workspace",
    displayName: "Space workspace",
    requires: {
      projectCheckout: false,
      gitCheckout: false,
      gitRemote: false,
      projectless: true,
    },
    inputs: z.object({ spaceId: z.string().regex(/^spc_[a-z0-9]+$/u) }),
    additionalProviders: [
      ...defaultEnvironmentProviderRecords(),
      personalWorkspaceRecord(),
    ],
    decide: () => ({ action: "wait", reason: "Preparing Space workspace" }),
  });
}

function seedSpace(harness: TestAppHarness, name: string) {
  const result = createSpace(harness.db, harness.hub, { name });
  if (result.status !== "created") throw new Error("Expected Space");
  return result.space;
}

function spawn(
  harness: TestAppHarness,
  args: {
    environment: Parameters<
      typeof createThreadFromRequest
    >[1]["environment"];
    projectId: string;
    spaceId?: string;
  },
) {
  return createThreadFromRequest(harness.deps, {
    environment: args.environment,
    input: textInput("Work"),
    origin: "sdk",
    projectId: args.projectId,
    providerId: "codex",
    model: "requested-model",
    startedOnBehalfOf: null,
    ...(args.spaceId === undefined ? {} : { spaceId: args.spaceId }),
  });
}

function setup(harness: TestAppHarness) {
  const { host } = seedHostSession(harness.deps, { id: "host-space-default" });
  seedPrimaryHost(harness.deps, host.id);
  ensurePersonalProject(harness.db);
  return { host, providers: installProviders() };
}

describe("project-default environment for a Space thread", () => {
  it("runs a project-less Space thread in the Space directory on the default machine", async () => {
    await withTestHarness(async (harness) => {
      const { host, providers } = setup(harness);
      const space = seedSpace(harness, "Default env");

      const thread = await spawn(harness, {
        environment: { type: "project-default" },
        projectId: PERSONAL_PROJECT_ID,
        spaceId: space.id,
      });

      const context = await providers.waitForProvision();
      expect(context.inputs).toEqual({ spaceId: space.id });
      expect(context.machine).toEqual({ type: "existing", hostId: host.id });
      expect(
        getPreparingEnvironment(harness.db, thread.id)?.environmentProviderId,
      ).toBe("space-workspace");
    });
  });

  it("leaves an explicit personal-workspace provider unchanged", async () => {
    await withTestHarness(async (harness) => {
      const { host } = setup(harness);
      const space = seedSpace(harness, "Explicit personal");

      const thread = await spawn(harness, {
        environment: {
          type: "provider",
          environmentProviderId: "personal-workspace",
          machine: { type: "existing", hostId: host.id },
          inputs: null,
        },
        projectId: PERSONAL_PROJECT_ID,
        spaceId: space.id,
      });

      expect(
        getPreparingEnvironment(harness.db, thread.id)?.environmentProviderId,
      ).toBe("personal-workspace");
    });
  });

  it("leaves a thread without a Space on the personal workspace", async () => {
    await withTestHarness(async (harness) => {
      setup(harness);

      const thread = await spawn(harness, {
        environment: { type: "project-default" },
        projectId: PERSONAL_PROJECT_ID,
      });

      expect(
        getPreparingEnvironment(harness.db, thread.id)?.environmentProviderId,
      ).toBe("personal-workspace");
    });
  });

  it("leaves a standard project thread in a Space on the project checkout", async () => {
    await withTestHarness(async (harness) => {
      const { host } = setup(harness);
      const space = seedSpace(harness, "Standard project");
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/space-default-environment",
      });

      const thread = await spawn(harness, {
        environment: { type: "project-default" },
        projectId: project.id,
        spaceId: space.id,
      });

      await expect
        .poll(() => {
          const environmentId = getThread(harness.db, thread.id)?.environmentId;
          return environmentId
            ? getEnvironment(harness.db, environmentId)?.environmentProviderId
            : undefined;
        })
        .toBe("project-checkout");
    });
  });
});
