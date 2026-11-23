import type {
  PluginEnvironmentProviderCreateContext,
  PluginEnvironmentProviderProgress,
} from "@get-bb/plugin-sdk/environment-provider";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
  type FakePluginHarness,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import plugin from "./server.js";
import { spaceWorkspaceHostContract } from "./contract.js";
import { SPACE_WORKSPACE_ENVIRONMENT_PROVIDER_ID } from "./provider-id.js";
import { SPACE_ID_PATTERN, spaceWorkspaceInputsSchema } from "./spaces.js";

type Project = PluginEnvironmentProviderCreateContext["project"];
type HostRpcCall = FakePluginHarness["experimental_hostRpcCalls"][number];

const HOST_ID = "host_a";
const SPACE_ID = "spc_2345abcdef";
const ROOT = "/data";
const SPACE_PATH = `${ROOT}/spaces/${SPACE_ID}`;

const PERSONAL_PROJECT: Project = {
  id: "personal",
  kind: "personal",
  name: "Personal",
  gitRemoteUrl: null,
  autoDecide: true,
  createdAt: 1,
  updatedAt: 1,
};

async function setup() {
  const calls: unknown[] = [];
  const { bb, harness } = createFakePluginHost({
    experimental_callHostRpc: async (call: HostRpcCall) => {
      if (call.method !== "ensureSpaceDirectory") {
        throw new Error(`unexpected host method ${call.method}`);
      }
      const input = spaceWorkspaceHostContract.ensureSpaceDirectory.input.parse(
        call.input,
      );
      calls.push({ hostId: call.hostId, input });
      return { path: `${ROOT}/spaces/${input.spaceId}` };
    },
  });
  await plugin(bb);
  const provider = harness.registrations.environmentProviders.get(
    SPACE_WORKSPACE_ENVIRONMENT_PROVIDER_ID,
  );
  if (provider === undefined) throw new Error("Provider not registered");
  const steps: string[] = [];
  const report: PluginEnvironmentProviderProgress = {
    step: (text) => steps.push(text),
    log: () => undefined,
  };
  const context = {
    environment: { id: "env_1", name: "Test space", projectId: "personal" },
    project: PERSONAL_PROJECT,
    host: makeHostResponse({ id: HOST_ID, name: "Fake machine" }),
    thread: makeThreadResponse({ id: "thr_1", projectId: "personal" }),
    projectCheckout: null,
    gitRemote: null,
    inputs: { spaceId: SPACE_ID },
    suggestedBranchName: "bb/test",
    branchName: async () => "bb/test",
    setup: async () => undefined,
    adopt: async () => undefined,
    attempt: 1,
    pathKey: "thr_1",
    experimental_claimPath: async () => true,
    report,
    signal: new AbortController().signal,
  };
  return { calls, provider, context, steps };
}

describe("space workspace provider", () => {
  it("is a projectless provider that keeps its environment", async () => {
    const f = await setup();
    expect(f.provider.requires).toMatchObject({
      projectless: true,
      projectCheckout: false,
    });
    expect(f.provider.policy?.retireGraceMs).toBeNull();
    expect(f.provider.displayName).toBe("Space directory");
  });

  it("creates the Space directory through the host without using the path key", async () => {
    const f = await setup();
    expect(await f.provider.create(f.context)).toEqual({
      status: "created",
      path: SPACE_PATH,
      ownsPath: true,
    });
    expect(f.calls).toEqual([
      { hostId: HOST_ID, input: { spaceId: SPACE_ID } },
    ]);
    expect(f.steps).toEqual(["Preparing Space directory…"]);
    const other = await f.provider.create({ ...f.context, pathKey: "thr_2" });
    expect(other).toMatchObject({ path: SPACE_PATH });
  });

  it("passes directoryRoot to the host, including null, and omits it for stored legacy inputs", async () => {
    const f = await setup();
    await f.provider.create({
      ...f.context,
      inputs: { spaceId: SPACE_ID, directoryRoot: "/work" },
    });
    await f.provider.create({
      ...f.context,
      inputs: { spaceId: SPACE_ID, directoryRoot: null },
    });
    await f.provider.create(f.context);
    expect(f.calls).toEqual([
      { hostId: HOST_ID, input: { spaceId: SPACE_ID, directoryRoot: "/work" } },
      { hostId: HOST_ID, input: { spaceId: SPACE_ID, directoryRoot: null } },
      { hostId: HOST_ID, input: { spaceId: SPACE_ID } },
    ]);
  });

  it("reports a host failure as a failed result", async () => {
    const { bb, harness } = createFakePluginHost({
      experimental_callHostRpc: async () => {
        throw new Error("Space id must be a single path segment: x");
      },
    });
    await plugin(bb);
    const provider = harness.registrations.environmentProviders.get(
      SPACE_WORKSPACE_ENVIRONMENT_PROVIDER_ID,
    );
    const f = await setup();
    const result = await provider?.create(f.context);
    expect(result).toEqual({
      status: "failed",
      message: "Space id must be a single path segment: x",
    });
  });

  it("removes without touching the directory", async () => {
    const f = await setup();
    await f.provider.create(f.context);
    const callsBefore = f.calls.length;
    const result = await f.provider.remove({
      environment: null,
      hostId: HOST_ID,
      path: SPACE_PATH,
      pathKey: "thr_1",
      resource: null,
      attempt: 1,
      report: f.context.report,
      signal: new AbortController().signal,
    });
    expect(result).toEqual({ status: "removed" });
    expect(f.calls.length).toBe(callsBefore);
  });
});

describe("space workspace inputs", () => {
  it("accepts ids made by the server and rejects anything else", () => {
    expect(
      spaceWorkspaceInputsSchema.safeParse({ spaceId: SPACE_ID }).success,
    ).toBe(true);
    for (const bad of [
      {},
      { spaceId: "" },
      { spaceId: "../x" },
      { spaceId: "spc_a/../../b" },
      { spaceId: "spc_UPPERCASE1" },
      { spaceId: "spc_short" },
      { spaceId: SPACE_ID, extra: true },
    ]) {
      expect(spaceWorkspaceInputsSchema.safeParse(bad).success).toBe(false);
    }
    for (const good of [
      { spaceId: SPACE_ID, directoryRoot: "/work" },
      { spaceId: SPACE_ID, directoryRoot: null },
    ]) {
      expect(spaceWorkspaceInputsSchema.safeParse(good).success).toBe(true);
    }
    expect(
      spaceWorkspaceInputsSchema.safeParse({
        spaceId: SPACE_ID,
        directoryRoot: "",
      }).success,
    ).toBe(false);
    expect(SPACE_ID_PATTERN.test("spc_2345abcdef\n")).toBe(false);
  });
});
