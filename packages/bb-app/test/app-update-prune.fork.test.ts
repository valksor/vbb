import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatAppUpdateVersionsDir } from "@bb/config/app-update";
import {
  formatNpmRevisionPackageRoot,
  pruneNpmRevisions,
} from "../src/app-update/npm-revision.js";

const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("npm revision directories", () => {
  it("keep vbb's revisions under vbb-versions/node_modules/@valksor/vbb", () => {
    expect(formatAppUpdateVersionsDir("/data")).toBe("/data/vbb-versions");
    expect(formatNpmRevisionPackageRoot("/data", "1.2.3")).toBe(
      "/data/vbb-versions/1.2.3/node_modules/@valksor/vbb",
    );
  });

  it("prunes vbb-versions and leaves official bb's app-versions alone", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "vbb-prune-"));
    scratchDirs.push(dataDir);
    const officialRoot = join(
      dataDir,
      "app-versions",
      "9.9.9",
      "node_modules",
      "bb-app",
    );
    mkdirSync(officialRoot, { recursive: true });
    writeFileSync(join(officialRoot, "package.json"), "{}");
    for (const version of ["1.0.0", "1.1.0"]) {
      mkdirSync(formatNpmRevisionPackageRoot(dataDir, version), {
        recursive: true,
      });
    }

    await pruneNpmRevisions({
      dataDir,
      keepPackageRoots: [formatNpmRevisionPackageRoot(dataDir, "1.1.0")],
    });

    expect(readdirSync(formatAppUpdateVersionsDir(dataDir))).toEqual(["1.1.0"]);
    expect(readdirSync(join(dataDir, "app-versions"))).toEqual(["9.9.9"]);
    expect(readdirSync(officialRoot)).toEqual(["package.json"]);
  });

  it("never reads vbb-versions through the official directory name", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "vbb-prune-"));
    scratchDirs.push(dataDir);
    const ours = formatNpmRevisionPackageRoot(dataDir, "2.0.0");
    mkdirSync(ours, { recursive: true });
    expect(formatAppUpdateVersionsDir(dataDir)).not.toContain("app-versions");
    await pruneNpmRevisions({
      dataDir: join(dataDir, "elsewhere"),
      keepPackageRoots: [],
    });
    expect(readdirSync(join(dataDir, "vbb-versions"))).toEqual(["2.0.0"]);
  });
});
