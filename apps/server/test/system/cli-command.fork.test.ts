import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_LAUNCHER_MARKER } from "@bb/config/cli-command";
import { createCliCommandService } from "../../src/services/system/cli-command.js";

const OFFICIAL_MARKER =
  "Written by bb: runs the bb command of the bb installed on this computer.";
const posixIt = process.platform === "win32" ? it.skip : it;
const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function writeExecutable(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function createFixture() {
  const home = join(
    realpathSync(mkdtempSync(join(tmpdir(), "vbb-cli-command-"))),
    "home",
  );
  scratchDirs.push(dirname(home));
  const localBin = join(home, ".local", "bin");
  const launcherPath = join(home, ".bb", "bin", "vbb");
  writeExecutable(launcherPath, `#!/bin/sh\n# ${CLI_LAUNCHER_MARKER}\n`);
  const officialLauncher = join(home, ".bb", "bin", "bb");
  const officialBody = `#!/bin/sh\n# ${OFFICIAL_MARKER}\nexec official\n`;
  writeExecutable(officialLauncher, officialBody);
  mkdirSync(localBin, { recursive: true });
  const officialLink = join(localBin, "bb");
  symlinkSync(officialLauncher, officialLink);
  const service = createCliCommandService({
    env: { PATH: [localBin, "/usr/bin"].join(":") },
    homeDir: home,
    launcherPath,
    platform: "linux",
    windowsUserPath: {
      read: () => Promise.reject(new Error("not Windows")),
      write: () => Promise.reject(new Error("not Windows")),
    },
  });
  return {
    launcherPath,
    localBin,
    officialBody,
    officialLauncher,
    officialLink,
    service,
  };
}

describe("the vbb command link", () => {
  posixIt(
    "links vbb and never reads, writes, or removes a bb link or bb's launcher marker",
    async () => {
      const fixture = createFixture();
      const link = join(fixture.localBin, "vbb");

      const status = await fixture.service.getStatus();
      expect(status.installedPath).toBeNull();
      expect(status.shadowedBy).toBeNull();

      await expect(fixture.service.install()).resolves.toMatchObject({
        installedPath: link,
      });
      expect(readlinkSync(link)).toBe(fixture.launcherPath);
      await fixture.service.remove();

      expect(existsSync(link)).toBe(false);
      expect(readlinkSync(fixture.officialLink)).toBe(fixture.officialLauncher);
      expect(readFileSync(fixture.officialLauncher, "utf8")).toBe(
        fixture.officialBody,
      );
      expect(lstatSync(fixture.officialLink).isSymbolicLink()).toBe(true);
    },
  );

  posixIt(
    "does not treat an official bb link as its own, even when the files share a marker",
    async () => {
      const fixture = createFixture();
      writeFileSync(
        fixture.officialLauncher,
        `#!/bin/sh\n# ${CLI_LAUNCHER_MARKER}\n`,
      );

      const status = await fixture.service.getStatus();

      expect(status.installedPath).toBeNull();
      await fixture.service.remove();
      expect(lstatSync(fixture.officialLink).isSymbolicLink()).toBe(true);
    },
  );

  posixIt("uses the vbb marker text, not bb's", () => {
    expect(CLI_LAUNCHER_MARKER).toBe(
      "Written by vbb: runs the vbb command of the vbb installed on this computer.",
    );
    expect(CLI_LAUNCHER_MARKER).not.toBe(OFFICIAL_MARKER);
  });

  posixIt(
    "tells the user a vbb already on PATH from npm is in the way",
    async () => {
      const fixture = createFixture();
      const npmRoot = join(dirname(dirname(fixture.localBin)), "npm");
      const packageRoot = join(npmRoot, "lib", "vbb");
      writeExecutable(join(packageRoot, "dist", "vbb.js"), "");
      writeFileSync(
        join(packageRoot, "package.json"),
        JSON.stringify({ name: "@valksor/vbb" }),
      );
      const npmBin = join(npmRoot, "bin", "vbb");
      mkdirSync(dirname(npmBin), { recursive: true });
      symlinkSync(join(packageRoot, "dist", "vbb.js"), npmBin);
      const service = createCliCommandService({
        env: { PATH: [join(npmRoot, "bin"), "/usr/bin"].join(":") },
        homeDir: dirname(dirname(fixture.localBin)),
        launcherPath: fixture.launcherPath,
        platform: "linux",
        windowsUserPath: {
          read: () => Promise.reject(new Error("not Windows")),
          write: () => Promise.reject(new Error("not Windows")),
        },
      });

      await expect(service.getStatus()).resolves.toMatchObject({
        shadowedBy: { path: npmBin, source: "npm" },
      });
    },
  );
});
