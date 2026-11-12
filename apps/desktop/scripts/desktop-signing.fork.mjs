import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { resolveDesktopLocalBuild } from "./desktop-local-build.fork.mjs";

const MAC_SIGNING_KEYS = [
  "CSC_LINK",
  "CSC_KEY_PASSWORD",
  "APPLE_ID",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_TEAM_ID",
];
const WINDOWS_SIGNING_KEYS = ["WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD"];
const DEVELOPER_ID_AUTHORITY = /^Authority=Developer ID Application:/mu;

function keysPresent(env, keys) {
  return keys.every(
    (key) => typeof env[key] === "string" && env[key].trim().length > 0,
  );
}

export function desktopSignedBuildFlag(env, platform) {
  if (resolveDesktopLocalBuild(env)) {
    return "0";
  }
  if (platform === "darwin") {
    return keysPresent(env, MAC_SIGNING_KEYS) ? "1" : "0";
  }
  if (platform === "win32") {
    return keysPresent(env, WINDOWS_SIGNING_KEYS) ? "1" : "0";
  }
  return "0";
}

function defaultRun(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return {
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
    status: result.status,
  };
}

export async function listSignedArtifacts({ platform, productName, releaseDir }) {
  const entries = await readdir(releaseDir, { withFileTypes: true });
  if (platform === "darwin") {
    return entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("mac"))
      .map((entry) => join(releaseDir, entry.name, `${productName}.app`));
  }
  return [
    join(releaseDir, "win-unpacked", `${productName}.exe`),
    ...entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".exe"))
      .map((entry) => join(releaseDir, entry.name)),
  ];
}

export async function verifyBuiltDesktopSignature({
  list = listSignedArtifacts,
  platform,
  productName,
  releaseDir,
  run = defaultRun,
}) {
  const artifacts = await list({ platform, productName, releaseDir });
  if (artifacts.length === 0) {
    return [`No built ${productName} artifact found under ${releaseDir}.`];
  }
  const failures = [];
  for (const artifact of artifacts) {
    const result =
      platform === "darwin"
        ? run("codesign", ["--verify", "--deep", "--strict", artifact])
        : run("signtool", ["verify", "/pa", artifact]);
    if (result.status !== 0) {
      failures.push(`${artifact}: ${result.output}`);
      continue;
    }
    if (platform === "darwin") {
      const details = run("codesign", ["-dv", "--verbose=4", artifact]);
      if (
        details.status !== 0 ||
        !DEVELOPER_ID_AUTHORITY.test(details.output)
      ) {
        failures.push(
          `${artifact}: the signature does not chain to a Developer ID Application certificate (an ad hoc or self-signed build verifies but cannot auto-update)\n${details.output}`,
        );
      }
    }
  }
  return failures;
}

export async function verifySignedDesktopBuild({
  electronBuilderArgs,
  env,
  productName,
  releaseDir,
  run,
}) {
  const platform = electronBuilderArgs.includes("--mac")
    ? "darwin"
    : electronBuilderArgs.includes("--win")
      ? "win32"
      : null;
  if (platform === null || desktopSignedBuildFlag(env, platform) !== "1") {
    return null;
  }
  const failures = await verifyBuiltDesktopSignature({
    platform,
    productName,
    releaseDir,
    ...(run === undefined ? {} : { run }),
  });
  return failures.length === 0
    ? null
    : `BB_DESKTOP_SIGNED was baked into this build, but its signature does not verify:\n${failures.join("\n")}`;
}
