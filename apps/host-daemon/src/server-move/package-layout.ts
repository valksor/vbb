import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { BRAND_PACKAGE_NAMES } from "@bb/config/brand";
import { pathExists } from "./fs.js";

const BB_APP_VERSION_DEV_FALLBACK = "0.0.0-dev";

const packageJsonVersionSchema = z.object({ version: z.string().min(1) });

export function resolvePackagedBbAppRoot(
  daemonEntryPath: string | null,
): string | null {
  if (daemonEntryPath === null) {
    return null;
  }
  const distDir = dirname(resolve(daemonEntryPath));
  const hostDaemonDir = dirname(distDir);
  if (
    basename(daemonEntryPath) !== "daemon-bundle.mjs" ||
    basename(distDir) !== "dist" ||
    basename(hostDaemonDir) !== "host-daemon"
  ) {
    return null;
  }
  return dirname(hostDaemonDir);
}

export function npmPrefixBbAppRoots(npmPrefix: string): string[] {
  return BRAND_PACKAGE_NAMES.map((name) =>
    join(npmPrefix, "lib", "node_modules", name),
  );
}

export async function resolveBbServerEntry(
  packageRoot: string,
): Promise<string | null> {
  const serverEntry = join(packageRoot, "dist", "bb-server.js");
  const required = [
    join(packageRoot, "dist", "bb-app.js"),
    serverEntry,
    join(packageRoot, "server", "dist", "index.js"),
    join(packageRoot, "app", "dist", "index.html"),
  ];
  for (const path of required) {
    if (!(await pathExists(path))) {
      return null;
    }
  }
  return serverEntry;
}

export async function resolveBbAppLauncherEntry(
  packageRoot: string,
): Promise<string | null> {
  const entry = join(packageRoot, "dist", "bb-app.js");
  return (await pathExists(entry)) ? entry : null;
}

export async function readBbAppVersion(args: {
  env: NodeJS.ProcessEnv;
  packageRoot: string | null;
}): Promise<string> {
  const configured = args.env.BB_APP_VERSION?.trim();
  if (configured !== undefined && configured !== "") {
    return configured;
  }
  if (args.packageRoot === null) {
    return BB_APP_VERSION_DEV_FALLBACK;
  }
  try {
    return packageJsonVersionSchema.parse(
      JSON.parse(
        await readFile(join(args.packageRoot, "package.json"), "utf8"),
      ),
    ).version;
  } catch {
    return BB_APP_VERSION_DEV_FALLBACK;
  }
}
