import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type ServerMovedFile, writeServerMovedFile } from "@bb/server-archive";
import {
  collectLogPayloads,
  runCommand,
  setupCommandOutputTestEnvironment,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import { registerServerCommands } from "../../commands/server.js";

const tempDirs: string[] = [];

const register: CommandRegistrar = (program) =>
  registerServerCommands(
    program.enablePositionalOptions(),
    () => "http://server",
  );

const FAKE_INSTALLER = `#!/bin/sh
printf '%s\\n' "$@" >"$FAKE_INSTALLER_LOG"
exit 0
`;

function movedLock(): ServerMovedFile {
  return {
    version: 1,
    moveId: "move-1",
    movedAt: 1_700_000_000_000,
    fromHostId: "host-laptop",
    toHostId: "host-desktop",
    toHostName: "desktop",
    serverUrl: "https://me.getbb.app",
    mode: "connect",
    connectHandle: "me",
    oldCopyEntries: ["bb.db"],
  };
}

function serviceDefinition(dataDir: string, marked: boolean): string {
  const marker = marked ? "<key>BB_PRODUCT</key><string>vbb</string>" : "";
  return `<plist><dict><key>EnvironmentVariables</key><dict><key>BB_DATA_DIR</key><string>${dataDir}</string>${marker}</dict></dict></plist>\n`;
}

function systemdDefinition(dataDir: string, marked: boolean): string {
  return `[Service]\nEnvironment="BB_DATA_DIR=${dataDir}"\n${marked ? 'Environment="BB_PRODUCT=vbb"\n' : ""}`;
}

async function createFixture(options: { marked: boolean | null }) {
  const root = await mkdtemp(join(tmpdir(), "vbb-cli-machine-service-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  await mkdir(dataDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await writeServerMovedFile(dataDir, movedLock());
  await writeFile(
    join(dataDir, "auth.json"),
    JSON.stringify({ hostId: "host-laptop", hostKey: "secret" }),
  );
  await writeFile(
    join(dataDir, "config.json"),
    JSON.stringify({ serverUrl: "https://me.getbb.app" }),
  );
  if (options.marked !== null) {
    if (process.platform === "darwin") {
      await mkdir(join(homeDir, "Library", "LaunchAgents"), {
        recursive: true,
      });
      await writeFile(
        join(
          homeDir,
          "Library",
          "LaunchAgents",
          "app.getbb.host-daemon.test.plist",
        ),
        serviceDefinition(dataDir, options.marked),
      );
    } else {
      await mkdir(join(homeDir, ".config", "systemd", "user"), {
        recursive: true,
      });
      await writeFile(
        join(
          homeDir,
          ".config",
          "systemd",
          "user",
          "bb-host-daemon-test.service",
        ),
        systemdDefinition(dataDir, options.marked),
      );
    }
  }
  const installerPath = join(root, "install-machine.sh");
  await writeFile(installerPath, FAKE_INSTALLER);
  const installerLog = join(root, "installer.log");
  vi.stubEnv("HOME", homeDir);
  vi.stubEnv("BB_MACHINE_INSTALLER", installerPath);
  vi.stubEnv("FAKE_INSTALLER_LOG", installerLog);
  return { dataDir, installerLog };
}

afterAll(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { force: true, recursive: true });
  }
});

describe.skipIf(process.platform === "win32")(
  "vbb server install-machine-service and the service product marker",
  () => {
    setupCommandOutputTestEnvironment();

    it("refuses to replace a service vbb did not write, and never runs the installer", async () => {
      const fixture = await createFixture({ marked: false });

      await expect(
        runCommand(
          [
            "server",
            "install-machine-service",
            "--data-dir",
            fixture.dataDir,
            "--yes",
          ],
          register,
        ),
      ).rejects.toThrow("process.exit:1");

      expect(collectLogPayloads(vi.mocked(console.error))).toEqual([
        `Error: A machine service vbb did not write (official bb or an older build) uses this data dir (${fixture.dataDir}). Remove it there first, or use a separate data dir.`,
      ]);
      await expect(readFile(fixture.installerLog, "utf8")).rejects.toThrow();
    });

    it("replaces a service that carries the vbb marker", async () => {
      const fixture = await createFixture({ marked: true });

      await runCommand(
        [
          "server",
          "install-machine-service",
          "--data-dir",
          fixture.dataDir,
          "--yes",
          "--json",
        ],
        register,
      );

      expect(
        (await readFile(fixture.installerLog, "utf8")).trim().split("\n"),
      ).toEqual(["--adopt", "--data-dir", fixture.dataDir]);
    });

    it("installs when no service exists yet", async () => {
      const fixture = await createFixture({ marked: null });

      await runCommand(
        [
          "server",
          "install-machine-service",
          "--data-dir",
          fixture.dataDir,
          "--yes",
          "--json",
        ],
        register,
      );

      expect(await readFile(fixture.installerLog, "utf8")).toContain("--adopt");
    });
  },
);
