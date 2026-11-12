import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeDesktopRuntimeLicenseFiles } from "../scripts/desktop-license-files.fork.mjs";

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { force: true, recursive: true });
  }
});

const ROOT_PACKAGES = [
  "bb-app",
  "@bb/server",
  "@bb/host-daemon",
  "@bb/app",
  "@bb/cli",
  "@bb/bundled-plugins",
];

async function createRepo() {
  const repo = await mkdtemp(join(tmpdir(), "vbb-desktop-license-"));
  directories.push(repo);
  const desktopRoot = join(repo, "apps", "desktop");
  const bbApp = join(repo, "packages", "bb-app");
  await mkdir(join(desktopRoot, "node_modules"), { recursive: true });
  await mkdir(bbApp, { recursive: true });
  await symlink(bbApp, join(desktopRoot, "node_modules", "bb-app"));
  await writeFile(join(repo, "LICENSE"), "MIT License\n\nCopyright (c) 2026 Example\n");
  return { bbApp, desktopRoot };
}

describe("desktop runtime license files", () => {
  it("writes LICENSE and THIRD_PARTY_NOTICES into the bb-app package the desktop bundles", async () => {
    const { bbApp, desktopRoot } = await createRepo();

    const result = await writeDesktopRuntimeLicenseFiles({
      desktopRoot,
      listLicenses: async () => ({
        MIT: [{ name: "dep", paths: [], versions: ["1.0.0"] }],
        Unknown: [{ name: "odd", paths: [], versions: ["2.0.0"] }],
      }),
      listWorkspacePackages: async () =>
        new Map(ROOT_PACKAGES.map((name) => [name, {}])),
    });

    expect(await readFile(join(bbApp, "LICENSE"), "utf8")).toContain(
      "Copyright (c) 2026 vbb contributors",
    );
    const notices = await readFile(join(bbApp, "THIRD_PARTY_NOTICES"), "utf8");
    expect(notices).toContain("dep@1.0.0");
    expect(result.bbAppRoot).toBe(await realpath(bbApp));
    expect(result.gaps).toEqual({
      missingText: ["dep@1.0.0", "odd@2.0.0"],
      unknownLicense: ["odd@2.0.0"],
    });
  });

  it("writes nothing and fails when the license listing is empty", async () => {
    const { bbApp, desktopRoot } = await createRepo();

    await expect(
      writeDesktopRuntimeLicenseFiles({
        desktopRoot,
        listLicenses: async () => ({}),
        listWorkspacePackages: async () =>
          new Map(ROOT_PACKAGES.map((name) => [name, {}])),
      }),
    ).rejects.toThrow(/returned no packages/u);

    await expect(readFile(join(bbApp, "LICENSE"), "utf8")).rejects.toThrow();
  });
});
