import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { copyPluginRuntime } from "./prepare-plugin-runtime.js";

const guidePluginRoot = resolve(
  import.meta.dirname,
  "../../../plugins/bb-guide",
);

it("writes vbb commands into the skill references of a bundled plugin runtime", async () => {
  const targetDir = await mkdtemp(join(tmpdir(), "vbb-skill-runtime-"));
  try {
    await copyPluginRuntime({ sourceRoot: guidePluginRoot, targetDir });
    const reference = join(
      "skills",
      "bb-cli",
      "references",
      "command-index.md",
    );

    const bundled = await readFile(join(targetDir, reference), "utf8");
    const source = await readFile(join(guidePluginRoot, reference), "utf8");

    expect(bundled).toContain("`vbb thread");
    expect(bundled).not.toMatch(/`bb thread/u);
    expect(source).toMatch(/`bb thread/u);
  } finally {
    await rm(targetDir, { recursive: true, force: true });
  }
});
