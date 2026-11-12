import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_LAUNCHER_MARKER } from "@bb/config/cli-command";
import {
  formatCliLauncherPath,
  renderCliLauncher,
  resolveCliLauncherTarget,
  writeCliLauncher,
} from "../src/cli-launcher.js";

const OFFICIAL_MARKER =
  "Written by bb: runs the bb command of the bb installed on this computer.";
const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vbb-cli-launcher-"));
  scratchDirs.push(dir);
  return dir;
}

describe("vbb command launcher", () => {
  it("writes <dataDir>/bin/vbb (vbb.cmd on Windows) with its own marker", () => {
    expect(formatCliLauncherPath({ dataDir: "/d", platform: "linux" })).toBe(
      "/d/bin/vbb",
    );
    expect(
      formatCliLauncherPath({ dataDir: "C:\\d", platform: "win32" }),
    ).toMatch(/vbb\.cmd$/u);
    expect(CLI_LAUNCHER_MARKER).not.toBe(OFFICIAL_MARKER);
    expect(CLI_LAUNCHER_MARKER).toContain("Written by vbb");
  });

  it("targets dist/vbb.js and says vbb when the install is gone", () => {
    const target = resolveCliLauncherTarget({
      electron: false,
      env: {},
      execPath: "/usr/bin/node",
      packageRoot: "/pkg",
      platform: "linux",
    });
    expect(target).toMatchObject({
      entryPath: "/pkg/dist/vbb.js",
      kind: "direct",
    });
    const script = renderCliLauncher({
      dataDir: "/d",
      platform: "linux",
      target,
    });
    expect(script).toContain(`# ${CLI_LAUNCHER_MARKER}`);
    expect(script).toContain(
      "vbb has moved or been removed. Start vbb once to update this command.",
    );
  });

  it("never reads, writes, or removes an official bb launcher or marker", async () => {
    const dataDir = scratchDir();
    const bin = join(dataDir, "bin");
    mkdirSync(bin, { recursive: true });
    const official = join(bin, "bb");
    const officialBody = `#!/bin/sh\n# ${OFFICIAL_MARKER}\nexec official\n`;
    writeFileSync(official, officialBody);

    const launcherPath = formatCliLauncherPath({ dataDir, platform: "linux" });
    expect(launcherPath).toBe(join(bin, "vbb"));
    const first = await writeCliLauncher({
      content: "#!/bin/sh\n# ours\n",
      launcherPath,
    });
    expect(first).toBe("written");
    expect(existsSync(launcherPath)).toBe(true);
    expect(readFileSync(official, "utf8")).toBe(officialBody);
  });

  it("treats a vbb path without its marker as foreign and leaves it alone", async () => {
    const dataDir = scratchDir();
    const launcherPath = formatCliLauncherPath({ dataDir, platform: "linux" });
    mkdirSync(join(dataDir, "bin"), { recursive: true });
    writeFileSync(launcherPath, "#!/bin/sh\n# written by someone else\n");

    const result = await writeCliLauncher({
      content: renderCliLauncher({
        dataDir,
        platform: "linux",
        target: {
          electron: false,
          entryPath: "/pkg/dist/vbb.js",
          kind: "direct",
          runtimePath: "/usr/bin/node",
        },
      }),
      launcherPath,
    });

    expect(result).toBe("foreign");
    expect(readFileSync(launcherPath, "utf8")).toBe(
      "#!/bin/sh\n# written by someone else\n",
    );
  });

  it("replaces its own launcher", async () => {
    const dataDir = scratchDir();
    const launcherPath = formatCliLauncherPath({ dataDir, platform: "linux" });
    const content = (entry: string): string =>
      renderCliLauncher({
        dataDir,
        platform: "linux",
        target: {
          electron: false,
          entryPath: entry,
          kind: "direct",
          runtimePath: "/usr/bin/node",
        },
      });

    expect(
      await writeCliLauncher({ content: content("/a/vbb.js"), launcherPath }),
    ).toBe("written");
    expect(
      await writeCliLauncher({ content: content("/a/vbb.js"), launcherPath }),
    ).toBe("unchanged");
    expect(
      await writeCliLauncher({ content: content("/b/vbb.js"), launcherPath }),
    ).toBe("written");
  });
});
