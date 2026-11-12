import { BRAND_CLI, BRAND_WORKSPACE_PACKAGE } from "@bb/config/brand";

export const ARTIFACT_PACKAGE_NAME = BRAND_WORKSPACE_PACKAGE;
export const ARTIFACT_LICENSE_FILES = [
  "LICENSE",
  "THIRD_PARTY_NOTICES",
] as const;
export const ARTIFACT_EXTRA_HOST_DAEMON_FILES = [
  BRAND_CLI,
  `${BRAND_CLI}.cmd`,
] as const;

export const ARTIFACT_VBB_DIST_ENTRY = `${BRAND_CLI}.js`;

export const ARTIFACT_BIN: Readonly<Record<string, string>> = {
  [BRAND_CLI]: `dist/${ARTIFACT_VBB_DIST_ENTRY}`,
  bb: "dist/bb.js",
  "bb-app": "dist/bb-app.js",
  "bb-host-daemon": "dist/bb-host-daemon.js",
};

export function rewritePackageJsonForArtifact(
  packageJson: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const { publishConfig: _publishConfig, ...rest } = packageJson;
  return { ...rest, name: ARTIFACT_PACKAGE_NAME, bin: { ...ARTIFACT_BIN } };
}
