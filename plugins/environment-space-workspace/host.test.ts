import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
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

describe("space workspace host entry with a directory root", () => {
  async function createDirectoryRoot(): Promise<string> {
    return realpath(await createRoot());
  }

  it("creates <real root>/.bb/spaces/<id> lazily and returns it", async () => {
    const dataRoot = await createRoot();
    const directoryRoot = await createDirectoryRoot();
    const harness = createHarness(dataRoot);
    await expect(stat(join(directoryRoot, ".bb"))).rejects.toThrow();

    const result = await harness.experimental_call("ensureSpaceDirectory", {
      spaceId: VALID_ID,
      directoryRoot,
    });

    expect(result).toEqual({
      path: join(directoryRoot, ".bb", "spaces", VALID_ID),
    });
    expect((await stat(result.path)).isDirectory()).toBe(true);
    await expect(stat(join(dataRoot, "spaces"))).rejects.toThrow();
    const again = await harness.experimental_call("ensureSpaceDirectory", {
      spaceId: VALID_ID,
      directoryRoot,
    });
    expect(again).toEqual(result);
  });

  it("returns the real path when the root is reached through a symbolic link", async () => {
    const directoryRoot = await createDirectoryRoot();
    const linkParent = await createDirectoryRoot();
    const link = join(linkParent, "link");
    await symlink(directoryRoot, link);
    const harness = createHarness(await createRoot());

    const result = await harness.experimental_call("ensureSpaceDirectory", {
      spaceId: VALID_ID,
      directoryRoot: link,
    });

    expect(result.path).toBe(join(directoryRoot, ".bb", "spaces", VALID_ID));
  });

  it("fails with the host-machine message when the root is missing and never falls back to the data dir", async () => {
    const dataRoot = await createRoot();
    const missing = join(await createDirectoryRoot(), "missing");
    const harness = createHarness(dataRoot);

    await expect(
      harness.experimental_call("ensureSpaceDirectory", {
        spaceId: VALID_ID,
        directoryRoot: missing,
      }),
    ).rejects.toThrow(
      `Space directory ${missing} does not exist on this machine. The directory must exist on the machine that runs the thread.`,
    );
    await expect(stat(join(dataRoot, "spaces"))).rejects.toThrow();
  });

  it("refuses a relative root and a root that is a file", async () => {
    const directoryRoot = await createDirectoryRoot();
    const file = join(directoryRoot, "file.txt");
    await writeFile(file, "x");
    const harness = createHarness(await createRoot());

    await expect(
      harness.experimental_call("ensureSpaceDirectory", {
        spaceId: VALID_ID,
        directoryRoot: "relative/root",
      }),
    ).rejects.toThrow("Space directory must be an absolute path: relative/root");
    await expect(
      harness.experimental_call("ensureSpaceDirectory", {
        spaceId: VALID_ID,
        directoryRoot: file,
      }),
    ).rejects.toThrow(`Space directory is not a directory: ${file}`);
  });

  it.each(["../x", "spc_a/../../b", "..", "spc_2345abcdef/child", "/etc"])(
    "refuses the id %j under a root and creates nothing",
    async (spaceId) => {
      const directoryRoot = await createDirectoryRoot();
      const harness = createHarness(await createRoot());

      await expect(
        harness.experimental_call("ensureSpaceDirectory", {
          spaceId,
          directoryRoot,
        }),
      ).rejects.toThrow(spaceId);
      await expect(stat(join(directoryRoot, ".bb"))).rejects.toThrow();
    },
  );

  it("refuses a symbolic link at <root>/.bb and at <root>/.bb/spaces", async () => {
    const outside = await createDirectoryRoot();
    const harness = createHarness(await createRoot());

    const linkedBb = await createDirectoryRoot();
    await symlink(outside, join(linkedBb, ".bb"));
    await expect(
      harness.experimental_call("ensureSpaceDirectory", {
        spaceId: VALID_ID,
        directoryRoot: linkedBb,
      }),
    ).rejects.toThrow(
      `Space directory path contains a symbolic link: ${join(linkedBb, ".bb")}`,
    );

    const linkedSpaces = await createDirectoryRoot();
    await mkdir(join(linkedSpaces, ".bb"));
    await symlink(outside, join(linkedSpaces, ".bb", "spaces"));
    await expect(
      harness.experimental_call("ensureSpaceDirectory", {
        spaceId: VALID_ID,
        directoryRoot: linkedSpaces,
      }),
    ).rejects.toThrow("Space directory path contains a symbolic link");
    await expect(stat(join(outside, VALID_ID))).rejects.toThrow();
    await expect(stat(join(outside, "spaces"))).rejects.toThrow();
  });

  it("uses the data-dir path when directoryRoot is missing or null", async () => {
    const dataRoot = await createRoot();
    const harness = createHarness(dataRoot);

    for (const input of [
      { spaceId: VALID_ID },
      { spaceId: VALID_ID, directoryRoot: null },
    ]) {
      const result = await harness.experimental_call(
        "ensureSpaceDirectory",
        input,
      );
      expect(result).toEqual({ path: join(dataRoot, "spaces", VALID_ID) });
    }
  });
});
