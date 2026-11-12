import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BRAND_APP_COMMAND_NAMES,
  BRAND_APP_USAGE_LINES,
  BRAND_CLI_LAUNCHER_MARKER,
  BRAND_NPM_REGISTRY_URL,
  BRAND_POSTHOG_API_KEY,
  formatBrandAppHelp,
  isBrandPackageName,
  isVbbCliPath,
} from "../src/brand.fork.js";
import { CLI_LAUNCHER_MARKER } from "../src/cli-command.js";
import {
  APP_UPDATE_SHIM_LOCK_FILE_NAME,
  APP_UPDATE_STATE_FILE_NAME,
  formatAppUpdateVersionsDir,
} from "../src/app-update.js";
import { DEFAULT_BB_POSTHOG_API_KEY } from "../src/env-vars.js";
import {
  clearOwnBbAppRuntimeFile,
  formatBbAppRuntimeFilePath,
  readBbAppRuntimeFile,
  writeBbAppRuntimeFile,
} from "../src/app-runtime-file.js";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vbb-brand-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { force: true, recursive: true });
  }
});

describe("brand names", () => {
  it("accepts the workspace and the npm package name and nothing else", () => {
    expect(isBrandPackageName("bb-app")).toBe(true);
    expect(isBrandPackageName("@valksor/vbb")).toBe(true);
    expect(isBrandPackageName("vbb")).toBe(false);
    expect(isBrandPackageName("bb")).toBe(false);
    expect(isBrandPackageName(undefined)).toBe(false);
  });

  it("points the registry check at the scoped package", () => {
    expect(BRAND_NPM_REGISTRY_URL).toBe(
      "https://registry.npmjs.org/@valksor%2fvbb",
    );
  });

  it("keeps vbb's state files apart from official bb's names", () => {
    expect(APP_UPDATE_STATE_FILE_NAME).toBe("vbb-update.json");
    expect(APP_UPDATE_SHIM_LOCK_FILE_NAME).toBe("vbb-update-shim.json");
    expect(formatAppUpdateVersionsDir("/data")).toBe("/data/vbb-versions");
    expect(formatBbAppRuntimeFilePath("/data")).toBe("/data/vbb-runtime.json");
    expect(CLI_LAUNCHER_MARKER).toBe(BRAND_CLI_LAUNCHER_MARKER);
    expect(CLI_LAUNCHER_MARKER).not.toContain("Written by bb:");
  });

  it("ships telemetry with an empty key", () => {
    expect(BRAND_POSTHOG_API_KEY).toBe("");
    expect(DEFAULT_BB_POSTHOG_API_KEY).toBe("");
  });

  it("lists the launcher usage lines in the App help section", () => {
    const help = formatBrandAppHelp();
    expect(help.startsWith("\nApp:\n")).toBe(true);
    for (const line of BRAND_APP_USAGE_LINES) {
      expect(help).toContain(`  ${line}\n`);
    }
    for (const line of [
      "vbb client run-command <on|off>",
      "vbb client ssh-target list [--json]",
      "vbb client ssh-target remove <server-origin> [--host-id <id>]",
      "vbb config list",
      "vbb config unset <key>",
      "vbb env list",
      "vbb env unset <key>",
    ]) {
      expect(help).toContain(`  ${line}\n`);
    }
    expect(help).toMatch(/^ {2}vbb \[--data-dir <path>\] .*$/mu);
    expect(BRAND_APP_COMMAND_NAMES).toEqual([
      "start",
      "stop",
      "config",
      "env",
      "client",
      "host-daemon",
    ]);
  });
});

describe("runtime record isolation", () => {
  it("never reads, signals, or clears an official bb-app-runtime.json", async () => {
    const dataDir = await tempDir();
    const official = join(dataDir, "bb-app-runtime.json");
    const body = JSON.stringify({
      entryPath: "/usr/lib/bb-app/dist/bb-app.js",
      pid: process.pid,
      serverUrl: "http://127.0.0.1:38886",
      startedAt: new Date().toISOString(),
      surface: "web",
      version: "1.0.0",
    });
    await writeFile(official, body);

    expect(await readBbAppRuntimeFile(dataDir)).toBeNull();
    expect(await clearOwnBbAppRuntimeFile({ dataDir, pid: process.pid })).toBe(
      false,
    );
    await writeBbAppRuntimeFile({
      dataDir,
      entryPath: "/opt/vbb/dist/vbb.js",
      pid: process.pid,
      serverUrl: "http://127.0.0.1:38886",
      startedAt: new Date().toISOString(),
      surface: "web",
      version: "1.0.0",
    });
    expect(await readBbAppRuntimeFile(dataDir)).not.toBeNull();
    expect(await clearOwnBbAppRuntimeFile({ dataDir, pid: process.pid })).toBe(
      true,
    );
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(official, "utf8")).toBe(body);
  });
});

describe("isVbbCliPath", () => {
  it("is true only for a CLI with a vbb file beside it", async () => {
    const dir = await tempDir();
    const official = join(dir, "official", "bb");
    const ours = join(dir, "ours", "bb");
    for (const path of [official, ours]) {
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "#!/bin/sh\n");
      await chmod(path, 0o755);
    }
    await writeFile(join(dir, "ours", "vbb"), "");

    expect(isVbbCliPath(official)).toBe(false);
    expect(isVbbCliPath(ours)).toBe(true);
    expect(isVbbCliPath(join(dir, "missing", "bb"))).toBe(false);
  });

  it("rejects a launcher carrying official bb's marker even with a vbb file beside it", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "shared"), { recursive: true });
    const official = join(dir, "shared", "bb");
    await writeFile(
      official,
      `#!/bin/sh\n# Written by bb: runs the bb command of the bb installed on this computer.\nexec bb-real "$@"\n`,
    );
    await chmod(official, 0o755);
    await writeFile(join(dir, "shared", "vbb"), "");
    const ours = join(dir, "shared", "ours");
    await writeFile(ours, `#!/bin/sh\n# ${BRAND_CLI_LAUNCHER_MARKER}\n`);

    expect(isVbbCliPath(official)).toBe(false);
    expect(isVbbCliPath(ours)).toBe(true);
  });

  it("rejects a link whose target carries official bb's marker", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "install"), { recursive: true });
    await writeFile(
      join(dir, "install", "bb"),
      "# Written by bb: runs the bb command of the bb installed on this computer.\n",
    );
    await writeFile(join(dir, "install", "vbb"), "");
    await mkdir(join(dir, "links"), { recursive: true });
    await writeFile(join(dir, "links", "vbb"), "");
    await symlink(join(dir, "install", "bb"), join(dir, "links", "bb"));

    expect(isVbbCliPath(join(dir, "links", "bb"))).toBe(false);
  });

  it("ignores a path that names a directory, even with a vbb file beside it", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "shared", "bb-dir"), { recursive: true });
    await writeFile(join(dir, "shared", "vbb"), "");

    expect(isVbbCliPath(join(dir, "shared", "bb-dir"))).toBe(false);
  });

  it("follows a link to the real file", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "install"), { recursive: true });
    await writeFile(join(dir, "install", "bb"), "");
    await writeFile(join(dir, "install", "vbb"), "");
    await mkdir(join(dir, "links"), { recursive: true });
    await symlink(join(dir, "install", "bb"), join(dir, "links", "bb"));

    expect(isVbbCliPath(join(dir, "links", "bb"))).toBe(true);
  });
});
