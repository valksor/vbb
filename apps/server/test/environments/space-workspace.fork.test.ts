import {
  createSpace,
  ensurePersonalProject,
  environments,
  getEnvironment,
  getPreparingEnvironment,
  getThread,
  threads,
} from "@bb/db";
import { PERSONAL_PROJECT_ID } from "@bb/domain";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { and, eq, ne } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { WAITING_FOR_PATH_PROVISIONING_MESSAGE } from "../../src/services/environments/path-claim-wait.fork.js";
import { setPluginEnvironmentProviderBridge } from "../../src/services/plugins/plugin-environment-provider-registry.js";
import { createThreadFromRequest } from "../../src/services/threads/thread-create.js";
import { clearAllThreadProvisionSchedules } from "../../src/services/threads/thread-startup-store.js";
import { reportNextEnvironmentAttachSuccess } from "../helpers/commands.js";
import { readJson } from "../helpers/json.js";
import { textInput } from "../helpers/prompt-input.js";
import {
  seedEnvironment,
  seedHostSession,
  seedThread,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const PLUGIN_ID = "bb--environment-space-workspace";
const PROVIDER_ID = "space-workspace";
const ROOT = "/tmp/bb-space-workspace-test";
const CLAIM_MESSAGE =
  "Workspace path is already claimed by another provisioning.";

afterEach(() => {
  clearAllThreadProvisionSchedules();
  setPluginEnvironmentProviderBridge(undefined);
});

function spacePath(spaceId: string): string {
  return `${ROOT}/spaces/${spaceId}`;
}

async function installSpacePlugin(): Promise<{ ensureCalls: string[] }> {
  const ensureCalls: string[] = [];
  const fake = createFakePluginHost({
    pluginId: PLUGIN_ID,
    experimental_callHostRpc: async ({ method, input }) => {
      if (method !== "ensureSpaceDirectory") {
        throw new Error(`unexpected host method ${method}`);
      }
      const { spaceId } = z.object({ spaceId: z.string() }).parse(input);
      ensureCalls.push(spaceId);
      return { path: spacePath(spaceId) };
    },
  });
  const module = z
    .object({
      default: z.custom<(bb: BbPluginApi) => Promise<void>>(
        (value) => typeof value === "function",
      ),
    })
    .parse(
      await import(
        new URL(
          "../../../../plugins/environment-space-workspace/server.ts",
          import.meta.url,
        ).href
      ),
    );
  await module.default(fake.bb);
  const provider =
    fake.harness.registrations.environmentProviders.get(PROVIDER_ID);
  if (provider === undefined)
    throw new Error("Missing space-workspace provider");
  const record = { pluginId: PLUGIN_ID, provider };
  setPluginEnvironmentProviderBridge({
    listEnvironmentCompositions: () => [],
    listEnvironmentProviders: () => [record],
    getEnvironmentProvider: (id) => (id === PROVIDER_ID ? record : undefined),
    invokeProvider: async (_pluginId, _label, run) => ({
      ok: true,
      value: await run(),
    }),
    decisionTimeoutMs: 10_000,
  });
  return { ensureCalls };
}

function seedSpace(harness: TestAppHarness, name: string) {
  const result = createSpace(harness.db, harness.hub, { name });
  if (result.status !== "created") throw new Error("Expected Space");
  return result.space;
}

function startSpaceThread(
  harness: TestAppHarness,
  args: { hostId: string; spaceId: string; prompt: string },
) {
  return createThreadFromRequest(harness.deps, {
    environment: {
      type: "provider",
      environmentProviderId: PROVIDER_ID,
      machine: { type: "existing", hostId: args.hostId },
      inputs: { spaceId: args.spaceId },
    },
    input: textInput(args.prompt),
    origin: "app",
    projectId: PERSONAL_PROJECT_ID,
    providerId: "codex",
    model: "requested-model",
    spaceId: args.spaceId,
    startedOnBehalfOf: null,
  });
}

function liveSpaceEnvironments(harness: TestAppHarness, hostId: string) {
  return harness.db
    .select()
    .from(environments)
    .where(
      and(
        eq(environments.hostId, hostId),
        eq(environments.environmentProviderId, PROVIDER_ID),
        ne(environments.status, "destroyed"),
      ),
    )
    .all();
}

describe("space-workspace environment", () => {
  it("shares one environment row between project-less threads started one after the other", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-space-seq" });
      ensurePersonalProject(harness.db);
      const space = seedSpace(harness, "Sequential");
      const { ensureCalls } = await installSpacePlugin();

      const first = await startSpaceThread(harness, {
        hostId: host.id,
        spaceId: space.id,
        prompt: "first",
      });
      await reportNextEnvironmentAttachSuccess(harness, first.id);
      await vi.waitFor(() => {
        const row = getThread(harness.db, first.id);
        expect(row?.environmentId).not.toBeNull();
        expect(getEnvironment(harness.db, row!.environmentId!)).toMatchObject({
          status: "ready",
          claimPath: null,
          ownerThreadId: null,
        });
      });

      const second = await startSpaceThread(harness, {
        hostId: host.id,
        spaceId: space.id,
        prompt: "second",
      });
      await vi.waitFor(() =>
        expect(getThread(harness.db, second.id)?.environmentId).not.toBeNull(),
      );

      const firstEnvironmentId = getThread(harness.db, first.id)?.environmentId;
      expect(getThread(harness.db, second.id)?.environmentId).toBe(
        firstEnvironmentId,
      );
      const rows = liveSpaceEnvironments(harness, host.id);
      expect(rows.map((row) => row.id)).toEqual([firstEnvironmentId]);
      expect(rows[0]).toMatchObject({
        path: spacePath(space.id),
        projectId: PERSONAL_PROJECT_ID,
        environmentProviderPluginId: PLUGIN_ID,
      });
      expect(ensureCalls).toEqual([space.id, space.id]);
    });
  });

  it("lets two threads started at the same time share one row without either failing", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-space-conc" });
      ensurePersonalProject(harness.db);
      const space = seedSpace(harness, "Concurrent");
      await installSpacePlugin();

      const [first, second] = await Promise.all([
        startSpaceThread(harness, {
          hostId: host.id,
          spaceId: space.id,
          prompt: "first",
        }),
        startSpaceThread(harness, {
          hostId: host.id,
          spaceId: space.id,
          prompt: "second",
        }),
      ]);
      await vi.waitFor(
        () => {
          expect(getThread(harness.db, first.id)?.environmentId).not.toBeNull();
          expect(
            getThread(harness.db, second.id)?.environmentId,
          ).not.toBeNull();
        },
        { timeout: 10_000 },
      );

      expect(getThread(harness.db, second.id)?.environmentId).toBe(
        getThread(harness.db, first.id)?.environmentId,
      );
      expect(getThread(harness.db, first.id)?.status).not.toBe("error");
      expect(getThread(harness.db, second.id)?.status).not.toBe("error");
      expect(liveSpaceEnvironments(harness, host.id)).toHaveLength(1);
    });
  });

  describe("while a provisioning of the same provider holds the path claim", () => {
    async function holdClaim(
      harness: TestAppHarness,
      hostId: string,
      spaceId: string,
      status: "creating" | "provisioning" = "provisioning",
    ) {
      const holder = seedThread(harness.deps, {
        projectId: PERSONAL_PROJECT_ID,
        status: "starting",
        spaceId,
      });
      const held = seedEnvironment(harness.deps, {
        hostId,
        projectId: PERSONAL_PROJECT_ID,
        path: spacePath(spaceId),
        status,
        environmentProviderId: PROVIDER_ID,
        environmentProviderPluginId: PLUGIN_ID,
        isGitRepo: false,
      });
      harness.db
        .update(environments)
        .set({
          ownerThreadId: holder.id,
          claimPath: spacePath(spaceId),
        })
        .where(eq(environments.id, held.id))
        .run();
      return { holder, held };
    }

    it("makes the second thread wait, then adopt the same row once the claim is released", async () => {
      await withTestHarness(async (harness) => {
        const { host } = seedHostSession(harness.deps, {
          id: "host-space-wait",
        });
        ensurePersonalProject(harness.db);
        const space = seedSpace(harness, "Waiting");
        const { ensureCalls } = await installSpacePlugin();
        const { held } = await holdClaim(harness, host.id, space.id);

        const second = await startSpaceThread(harness, {
          hostId: host.id,
          spaceId: space.id,
          prompt: "second",
        });
        await vi.waitFor(() => {
          expect(getPreparingEnvironment(harness.db, second.id)).toMatchObject({
            status: "creating",
            path: null,
            claimPath: null,
            teardownStatus: null,
            statusMessage: WAITING_FOR_PATH_PROVISIONING_MESSAGE,
          });
        });
        await vi.waitFor(
          () => expect(ensureCalls.length).toBeGreaterThanOrEqual(2),
          { timeout: 10_000 },
        );
        expect(getThread(harness.db, second.id)?.status).toBe("starting");
        expect(getThread(harness.db, second.id)?.environmentId).toBeNull();

        harness.db
          .update(environments)
          .set({ ownerThreadId: null, claimPath: null, status: "ready" })
          .where(eq(environments.id, held.id))
          .run();

        await vi.waitFor(
          () => {
            expect(getThread(harness.db, second.id)?.environmentId).toBe(
              held.id,
            );
          },
          { timeout: 10_000 },
        );
        expect(getThread(harness.db, second.id)?.status).not.toBe("error");
        expect(
          liveSpaceEnvironments(harness, host.id).map((row) => row.id),
        ).toEqual([held.id]);
      });
    });

    it("also waits while the holder is still creating", async () => {
      await withTestHarness(async (harness) => {
        const { host } = seedHostSession(harness.deps, {
          id: "host-space-creating",
        });
        ensurePersonalProject(harness.db);
        const space = seedSpace(harness, "HolderCreating");
        await installSpacePlugin();
        await holdClaim(harness, host.id, space.id, "creating");

        const second = await startSpaceThread(harness, {
          hostId: host.id,
          spaceId: space.id,
          prompt: "second",
        });

        await vi.waitFor(() => {
          expect(
            getPreparingEnvironment(harness.db, second.id)?.statusMessage,
          ).toBe(WAITING_FOR_PATH_PROVISIONING_MESSAGE);
        });
        expect(getThread(harness.db, second.id)?.status).toBe("starting");
      });
    });

    it("lets the waiting thread build its own row when the holder's row is gone", async () => {
      await withTestHarness(async (harness) => {
        const { host } = seedHostSession(harness.deps, {
          id: "host-space-gone",
        });
        ensurePersonalProject(harness.db);
        const space = seedSpace(harness, "HolderGone");
        await installSpacePlugin();
        const { held } = await holdClaim(harness, host.id, space.id);

        const second = await startSpaceThread(harness, {
          hostId: host.id,
          spaceId: space.id,
          prompt: "second",
        });
        await vi.waitFor(() => {
          expect(
            getPreparingEnvironment(harness.db, second.id)?.statusMessage,
          ).toBe(WAITING_FOR_PATH_PROVISIONING_MESSAGE);
        });

        harness.db
          .update(environments)
          .set({
            ownerThreadId: null,
            claimPath: null,
            path: null,
            status: "destroyed",
            teardownStatus: "removed",
          })
          .where(eq(environments.id, held.id))
          .run();

        await vi.waitFor(
          () => {
            const environmentId = getThread(
              harness.db,
              second.id,
            )?.environmentId;
            expect(environmentId).not.toBeNull();
            expect(environmentId).not.toBe(held.id);
            expect(getEnvironment(harness.db, environmentId!)).toMatchObject({
              path: spacePath(space.id),
            });
          },
          { timeout: 10_000 },
        );
        expect(getThread(harness.db, second.id)?.status).not.toBe("error");
      });
    });
  });

  it.each([
    {
      name: "a different provider",
      claim: {
        environmentProviderId: "other-provider",
        pluginId: "other-plugin",
      },
      teardownStatus: null,
    },
    {
      name: "the same provider id from a different plugin",
      claim: { environmentProviderId: PROVIDER_ID, pluginId: "other-plugin" },
      teardownStatus: null,
    },
    {
      name: "the same provider while it is being removed",
      claim: { environmentProviderId: PROVIDER_ID, pluginId: PLUGIN_ID },
      teardownStatus: "running" as const,
    },
    {
      name: "the same provider and path in the error status with a stale claim",
      claim: { environmentProviderId: PROVIDER_ID, pluginId: PLUGIN_ID },
      teardownStatus: null,
      holderStatus: "error" as const,
    },
  ])(
    "still fails when the path claim is held by $name",
    async ({ claim, teardownStatus, holderStatus }) => {
      await withTestHarness(async (harness) => {
        const { host } = seedHostSession(harness.deps, {
          id: "host-space-foreign",
        });
        ensurePersonalProject(harness.db);
        const space = seedSpace(harness, "Foreign");
        await installSpacePlugin();
        const holder = seedThread(harness.deps, {
          projectId: PERSONAL_PROJECT_ID,
          status: "starting",
        });
        const held = seedEnvironment(harness.deps, {
          hostId: host.id,
          projectId: PERSONAL_PROJECT_ID,
          path: null,
          status: holderStatus ?? "provisioning",
          environmentProviderId: claim.environmentProviderId,
          environmentProviderPluginId: claim.pluginId,
          isGitRepo: false,
        });
        harness.db
          .update(environments)
          .set({
            ownerThreadId: holder.id,
            claimPath: spacePath(space.id),
            teardownStatus,
          })
          .where(eq(environments.id, held.id))
          .run();

        const thread = await startSpaceThread(harness, {
          hostId: host.id,
          spaceId: space.id,
          prompt: "blocked",
        });

        await vi.waitFor(() => {
          expect(getThread(harness.db, thread.id)?.status).toBe("error");
        });
        const failed = harness.db
          .select()
          .from(environments)
          .where(
            and(
              eq(environments.ownerThreadId, thread.id),
              eq(environments.environmentProviderId, PROVIDER_ID),
            ),
          )
          .get();
        expect(failed?.statusMessage).toContain(CLAIM_MESSAGE);
        expect(failed?.statusMessage).not.toContain(
          WAITING_FOR_PATH_PROVISIONING_MESSAGE,
        );
        expect(getEnvironment(harness.db, held.id)).toMatchObject({
          claimPath: spacePath(space.id),
          ownerThreadId: holder.id,
        });
      });
    },
  );

  describe("create request binding", () => {
    function createWithBinding(
      harness: TestAppHarness,
      args: { hostId: string; inputs: unknown; spaceId?: string },
    ) {
      ensurePersonalProject(harness.db);
      return harness.app.request("/api/v1/threads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          origin: "sdk",
          projectId: PERSONAL_PROJECT_ID,
          providerId: "codex",
          model: "requested-model",
          input: [{ type: "text", text: "Work" }],
          environment: {
            type: "provider",
            environmentProviderId: PROVIDER_ID,
            machine: { type: "existing", hostId: args.hostId },
            inputs: args.inputs,
          },
          ...(args.spaceId === undefined ? {} : { spaceId: args.spaceId }),
        }),
      });
    }

    it("returns 400 when inputs.spaceId is not the thread's Space", async () => {
      await withTestHarness(async (harness) => {
        const { host } = seedHostSession(harness.deps, {
          id: "host-space-bind",
        });
        await installSpacePlugin();
        const space = seedSpace(harness, "Bound");
        const other = seedSpace(harness, "Other");

        const mismatch = await createWithBinding(harness, {
          hostId: host.id,
          inputs: { spaceId: other.id },
          spaceId: space.id,
        });
        expect(mismatch.status).toBe(400);
        expect(await readJson(mismatch)).toMatchObject({
          message:
            "space-workspace environment must use the thread's own Space",
        });
        expect(harness.db.select().from(threads).all()).toEqual([]);
      });
    });

    it("returns 400 for inputs that are not a Space id", async () => {
      await withTestHarness(async (harness) => {
        const { host } = seedHostSession(harness.deps, {
          id: "host-space-bad",
        });
        await installSpacePlugin();
        const space = seedSpace(harness, "Bad");

        for (const inputs of [
          { spaceId: "../x" },
          { spaceId: "spc_a/../../b" },
          { spaceId: space.id, extra: true },
          {},
        ]) {
          const response = await createWithBinding(harness, {
            hostId: host.id,
            inputs,
            spaceId: space.id,
          });
          expect(response.status).toBe(400);
        }
        expect(harness.db.select().from(threads).all()).toEqual([]);
      });
    });
  });
});
