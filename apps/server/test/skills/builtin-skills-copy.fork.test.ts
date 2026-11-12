import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { makeTempDir } from "@bb/test-helpers";
import { describe, expect, it } from "vitest";
import {
  copyBuiltinSkills,
  resolveBuiltinSkillsRootPath,
} from "../../src/services/skills/builtin-skills-copy.js";
import { resolveServedBuiltinSkillsRoot } from "../../src/services/skills/builtin-skills-copy.fork.js";
import {
  resolveServerOwnedSkillCatalogEntries,
  SkillTreeRegistry,
} from "../../src/services/skills/injected-skills.js";
import type { ServerLogger } from "../../src/types.js";

const noopLogger: ServerLogger = {
  debug: () => undefined,
  error: () => undefined,
  info: () => undefined,
  warn: () => undefined,
};

describe("builtin skills copy for vbb", () => {
  it("writes vbb commands into the copied skill references and leaves the source alone", async () => {
    const targetPath = await makeTempDir();
    const skillsRootPath = resolveBuiltinSkillsRootPath();
    const reference = path.join("bb-cli", "references", "command-index.md");
    const source = await readFile(path.join(skillsRootPath, reference), "utf8");

    await copyBuiltinSkills({ skillsRootPath, targetPath });

    const copied = await readFile(path.join(targetPath, reference), "utf8");
    expect(copied).toContain("`vbb thread");
    expect(copied).not.toMatch(/`bb thread/u);
    expect(source).toMatch(/`bb thread/u);
  });
});

describe("served built-in skills root", () => {
  const reference = path.join("bb-cli", "references", "command-index.md");

  it("serves a rewritten copy under the vbb state dir for the source tree", async () => {
    const dataDir = await makeTempDir();
    const skillsRootPath = resolveBuiltinSkillsRootPath();

    const served = await resolveServedBuiltinSkillsRoot({
      dataDir,
      skillsRootPath,
    });

    expect(served).toBe(path.join(dataDir, "vbb", "builtin-skills"));
    const copied = await readFile(path.join(served, reference), "utf8");
    expect(copied).toContain("`vbb thread");
    expect(copied).not.toMatch(/`bb thread/u);
    expect(await readdir(path.join(dataDir, "vbb"))).toEqual([
      "builtin-skills",
    ]);
  });

  it("returns a packaged root unchanged and writes nothing", async () => {
    const dataDir = await makeTempDir();
    const skillsRootPath = path.join(
      await makeTempDir(),
      "dist",
      "builtin-skills",
    );

    const served = await resolveServedBuiltinSkillsRoot({
      dataDir,
      skillsRootPath,
    });

    expect(served).toBe(skillsRootPath);
    expect(await readdir(dataDir)).toEqual([]);
  });

  it("replaces a stale copy on the next call and leaves no staging dirs", async () => {
    const dataDir = await makeTempDir();
    const skillsRootPath = resolveBuiltinSkillsRootPath();
    const served = await resolveServedBuiltinSkillsRoot({
      dataDir,
      skillsRootPath,
    });
    const stalePath = path.join(served, "stale-skill");
    await mkdir(stalePath);
    await writeFile(path.join(stalePath, "SKILL.md"), "stale", "utf8");
    await writeFile(path.join(served, reference), "stale", "utf8");

    const again = await resolveServedBuiltinSkillsRoot({
      dataDir,
      skillsRootPath,
    });

    expect(again).toBe(served);
    expect(await readdir(served)).not.toContain("stale-skill");
    expect(await readFile(path.join(served, reference), "utf8")).toContain(
      "`vbb thread",
    );
    expect(await readdir(path.join(dataDir, "vbb"))).toEqual([
      "builtin-skills",
    ]);
  });

  it("keeps the previous copy and throws a clear error when the copy fails", async () => {
    const dataDir = await makeTempDir();
    const skillsRootPath = resolveBuiltinSkillsRootPath();
    const served = await resolveServedBuiltinSkillsRoot({
      dataDir,
      skillsRootPath,
    });
    await writeFile(path.join(served, "marker.txt"), "keep", "utf8");
    const missingSource = path.join(
      await makeTempDir(),
      "plugins",
      "bb-guide",
      "skills",
    );

    await expect(
      resolveServedBuiltinSkillsRoot({ dataDir, skillsRootPath: missingSource }),
    ).rejects.toThrow(/Failed to write the rewritten built-in skills copy/u);

    expect(await readFile(path.join(served, "marker.txt"), "utf8")).toBe(
      "keep",
    );
    expect(await readdir(path.join(dataDir, "vbb"))).toEqual([
      "builtin-skills",
    ]);
  });

  it("serves vbb commands through the server-owned skill catalog", async () => {
    const dataDir = await makeTempDir();
    const skillTreeRegistry = new SkillTreeRegistry();
    const served = await resolveServedBuiltinSkillsRoot({
      dataDir,
      skillsRootPath: resolveBuiltinSkillsRootPath(),
    });

    const entries = await resolveServerOwnedSkillCatalogEntries({
      builtinSkillsRootPath: served,
      dataDir,
      logger: noopLogger,
      skillTreeRegistry,
    });

    const builtin = entries.find(
      ({ provenance, runtimeSource }) =>
        provenance.kind === "builtin" &&
        runtimeSource.kind === "tree" &&
        runtimeSource.name === "bb-cli",
    );
    if (builtin === undefined || builtin.runtimeSource.kind !== "tree") {
      throw new Error("Expected a built-in bb-cli tree skill");
    }
    const treeRoot = skillTreeRegistry.resolve(builtin.runtimeSource.treeHash);
    expect(treeRoot).toBe(path.join(served, "bb-cli"));
    const content = await readFile(
      path.join(treeRoot ?? "", builtin.runtimeSource.entryPath),
      "utf8",
    );
    expect(content).toContain("`vbb ");
    expect(content).not.toMatch(/`bb /u);
  });
});
