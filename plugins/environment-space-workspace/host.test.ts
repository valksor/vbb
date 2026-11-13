import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterEach, describe, expect, it } from "vitest";
import { createSpaceWorkspaceHostEntry } from "./host.js";

const VALID_ID = "spc_2345abcdef";
const temporaryRoots: string[] = [];

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "bb-space-workspace-plugin-"));
  temporaryRoots.push(root);
  return root;
}

function createHarness(rootDataDir: string) {
  return experimental_createHostEntryHarness(createSpaceWorkspaceHostEntry(), {
    experimental_paths: {
      dataDir: join(rootDataDir, "plugins", "plugin-data"),
      tempDir: join(rootDataDir, "tmp"),
      internal_DO_NOT_USE_rootDataDir: rootDataDir,
    },
  });
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("space workspace host entry", () => {
  it("creates <root>/spaces/<id> and returns it", async () => {
    const root = await createRoot();
    const harness = createHarness(root);
    const result = await harness.experimental_call("ensureSpaceDirectory", {
      spaceId: VALID_ID,
    });
    expect(result).toEqual({ path: join(root, "spaces", VALID_ID) });
    expect((await stat(result.path)).isDirectory()).toBe(true);
  });

  it("returns the same directory on a repeated call", async () => {
    const root = await createRoot();
    const harness = createHarness(root);
    const first = await harness.experimental_call("ensureSpaceDirectory", {
      spaceId: VALID_ID,
    });
    const second = await harness.experimental_call("ensureSpaceDirectory", {
      spaceId: VALID_ID,
    });
    expect(second).toEqual(first);
  });

  it("uses the daemon root, not the plugin data directory", async () => {
    const root = await createRoot();
    const harness = createHarness(root);
    const result = await harness.experimental_call("ensureSpaceDirectory", {
      spaceId: VALID_ID,
    });
    expect(result.path.startsWith(join(root, "plugins"))).toBe(false);
  });

  it.each(["", "relative/dir"])(
    "fails clearly when the daemon root data dir is %j",
    async (rootDataDir) => {
      const harness = experimental_createHostEntryHarness(
        createSpaceWorkspaceHostEntry(),
        {
          experimental_paths: {
            dataDir: "/test/plugin-data",
            tempDir: "/test/plugin-temp",
            internal_DO_NOT_USE_rootDataDir: rootDataDir,
          },
        },
      );
      await expect(
        harness.experimental_call("ensureSpaceDirectory", {
          spaceId: VALID_ID,
        }),
      ).rejects.toThrow("Update the host daemon");
    },
  );

  it.each([
    "../x",
    "spc_a/../../b",
    ".",
    "..",
    "",
    "/etc",
    "spc_2345abcdef/child",
    "spc_2345abcde",
    "spc_2345abcdefg",
    "SPC_2345abcdef",
    "spc_2345abcde0",
    "spc_2345abcdef\0",
  ])("rejects the id %j and names it in the error", async (spaceId) => {
    const root = await createRoot();
    const harness = createHarness(root);
    const failure = await harness
      .experimental_call("ensureSpaceDirectory", { spaceId })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(Error);
    if (spaceId !== "") {
      expect((failure as Error).message).toContain(spaceId);
    }
    await expect(stat(join(root, "spaces"))).rejects.toThrow();
  });
});
