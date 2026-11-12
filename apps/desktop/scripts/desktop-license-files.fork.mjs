import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writeLicenseFiles } from "../../../scripts/prepare-vbb-publish.fork.mjs";

export async function writeDesktopRuntimeLicenseFiles({
  desktopRoot,
  listLicenses,
  listWorkspacePackages,
}) {
  const bbAppRoot = await realpath(join(desktopRoot, "node_modules", "bb-app"));
  const gaps = await writeLicenseFiles({
    ...(listLicenses === undefined ? {} : { listLicenses }),
    ...(listWorkspacePackages === undefined ? {} : { listWorkspacePackages }),
    repoRoot: resolve(desktopRoot, "..", ".."),
    targetDir: bbAppRoot,
  });
  return { bbAppRoot, gaps };
}
