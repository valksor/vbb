import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const SCRIPT_PATH = new URL(
  "../../src/assets/install-machine.sh",
  import.meta.url,
).pathname;
const SERVER_URL = "https://machine.getbb.app";
const PACKAGE_URL = `${SERVER_URL}/install/bb-app.tgz`;
const SERVER_HINT =
  "Check that this vbb server is reachable from this machine and serves /install/bb-app.tgz, then run the install command again.";
const roots: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function writeExecutable(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
  chmodSync(path, 0o755);
}

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "vbb-installer-fork-"));
  roots.push(root);
  const binDir = join(root, "bin");
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  for (const dir of [binDir, dataDir, homeDir]) {
    mkdirSync(dir, { recursive: true });
  }
  symlinkSync(process.execPath, join(binDir, "node"));
  return { binDir, dataDir, homeDir, root };
}

type Fixture = ReturnType<typeof createFixture>;

function writeCurl(fixture: Fixture, status: number): void {
  writeExecutable(
    join(fixture.binDir, "curl"),
    `#!/bin/sh
output=
while [ "$#" -gt 0 ]; do
  if [ "$1" = --output ]; then output=$2; shift 2; else shift; fi
done
[ -z "$output" ] || printf '%s' '{"message":"no artifact here"}' >"$output"
printf '%s' '${String(status).padStart(3, "0")}'
`,
  );
}

function bundle(): string {
  return JSON.stringify({
    credential: "join-secret",
    expiresAt: 4102444800000,
    hostId: "host-test",
    serverUrl: SERVER_URL,
  });
}

function environment(fixture: Fixture, extra: Record<string, string> = {}) {
  return {
    ...process.env,
    BB_DATA_DIR: fixture.dataDir,
    BB_ENROLLMENT: bundle(),
    BB_INSTALL_SKIP_SERVICE: "1",
    HOME: fixture.homeDir,
    PATH: [fixture.binDir, "/usr/bin", "/bin"].join(delimiter),
    ...extra,
  };
}

function runInstaller(fixture: Fixture, extra: Record<string, string> = {}) {
  return spawnSync("sh", [SCRIPT_PATH, "--bootstrap-env", "BB_ENROLLMENT"], {
    encoding: "utf8",
    env: environment(fixture, extra),
  });
}

function runShim(
  fixture: Fixture,
  args: string[],
  extra: Record<string, string> = {},
) {
  const env: NodeJS.ProcessEnv = environment(fixture, extra);
  if (extra.BB_DATA_DIR === undefined) {
    delete env.BB_DATA_DIR;
  }
  return spawnSync(join(fixture.homeDir, ".local", "bin", "vbb"), args, {
    encoding: "utf8",
    env,
  });
}

describe.skipIf(process.platform === "win32")(
  "machine installer fails closed",
  () => {
    it("does not fall back to a bb-app on PATH when the server artifact fails", () => {
      for (const status of [500, 0]) {
        const fixture = createFixture();
        writeCurl(fixture, status);
        const invoked = join(fixture.root, "official-bb-app-ran");
        writeExecutable(
          join(fixture.binDir, "bb-app"),
          `#!/bin/sh\ntouch '${invoked}'\nexit 0\n`,
        );

        const result = runInstaller(fixture);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          `Could not download the server's bb-app package from ${PACKAGE_URL} (HTTP ${String(status).padStart(3, "0")}). ${SERVER_HINT}`,
        );
        expect(existsSync(invoked)).toBe(false);
        expect(existsSync(join(fixture.dataDir, "install-daemon.pid"))).toBe(
          false,
        );
      }
    });

    it("does not install from the npm registry when the server has no artifact", () => {
      const fixture = createFixture();
      writeCurl(fixture, 404);
      const npmLog = join(fixture.root, "npm.log");
      writeExecutable(
        join(fixture.binDir, "npm"),
        `#!/bin/sh\nprintf '%s\\n' "$*" >>'${npmLog}'\nexit 0\n`,
      );

      const result = runInstaller(fixture);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `Could not download the server's bb-app package from ${PACKAGE_URL} (HTTP 404). ${SERVER_HINT}`,
      );
      expect(existsSync(npmLog)).toBe(false);
    });

    it("does not take the enrollment CLI from a bb on PATH", () => {
      const source = readFileSync(SCRIPT_PATH, "utf8");
      expect(source).not.toContain("command -v bb ");
      expect(source).not.toContain("command -v bb-app");
      expect(source).not.toContain(
        'install -g "$bb_app_allow_scripts" --prefix "$machine_npm_prefix" bb-app',
      );
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "machine CLI shim and marker",
  () => {
    function install(): Fixture {
      const fixture = createFixture();
      writeCurl(fixture, 404);
      runInstaller(fixture);
      return fixture;
    }

    function writeMachineCli(directory: string, output: string): void {
      writeExecutable(
        join(directory, "npm", "bin", "vbb"),
        `#!/bin/sh\nprintf '%s' '${output}'\n`,
      );
    }

    it("publishes ~/.local/bin/vbb and writes the marker on every install run", () => {
      const fixture = install();
      expect(existsSync(join(fixture.homeDir, ".local", "bin", "vbb"))).toBe(
        true,
      );
      expect(existsSync(join(fixture.homeDir, ".local", "bin", "bb"))).toBe(
        false,
      );
      expect(existsSync(join(fixture.dataDir, "vbb-machine"))).toBe(true);
    });

    it("writes the marker when reinstalling into an existing directory", () => {
      const fixture = createFixture();
      writeFileSync(
        join(fixture.dataDir, "auth.json"),
        JSON.stringify({ hostId: "host-test", hostKey: "secret" }),
      );
      writeFileSync(join(fixture.dataDir, "host-id"), "host-test\n");
      expect(existsSync(join(fixture.dataDir, "vbb-machine"))).toBe(false);
      writeCurl(fixture, 404);

      runInstaller(fixture);

      expect(existsSync(join(fixture.dataDir, "vbb-machine"))).toBe(true);
    });

    it("runs the machine CLI of a marked directory selected with BB_DATA_DIR", () => {
      const fixture = install();
      writeMachineCli(fixture.dataDir, "marked-explicit");

      const result = runShim(fixture, ["machine", "enroll"], {
        BB_DATA_DIR: fixture.dataDir,
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toBe("marked-explicit");
    });

    it("skips an unmarked directory selected with BB_DATA_DIR", () => {
      const fixture = install();
      writeMachineCli(fixture.dataDir, "unmarked-explicit");
      rmSync(join(fixture.dataDir, "vbb-machine"));

      const result = runShim(fixture, ["machine", "enroll"], {
        BB_DATA_DIR: fixture.dataDir,
      });

      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain("unmarked-explicit");
      expect(result.stderr).toContain(
        "No installed vbb machine CLI is available.",
      );
    });

    it("uses a marked ~/.bb-machines directory in the last-resort loop and skips an unmarked one", () => {
      const fixture = install();
      rmSync(join(fixture.dataDir, "vbb-machine"));
      const unmarked = join(fixture.homeDir, ".bb-machines", "a-unmarked");
      const marked = join(fixture.homeDir, ".bb-machines", "b-marked");
      writeMachineCli(unmarked, "unmarked-glob");
      writeMachineCli(marked, "marked-glob");
      writeFileSync(join(marked, "vbb-machine"), "");

      const result = runShim(fixture, ["machine", "enroll"]);

      expect(result.status).toBe(0);
      expect(result.stdout).toBe("marked-glob");
    });

    it("never runs a machine CLI that only an official bb installed", () => {
      const fixture = install();
      rmSync(join(fixture.dataDir, "vbb-machine"));
      const official = join(fixture.homeDir, ".bb-machines", "official");
      writeExecutable(
        join(official, "npm", "bin", "bb"),
        "#!/bin/sh\necho official\n",
      );

      const result = runShim(fixture, ["machine", "enroll"]);

      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain("official");
      expect(
        readFileSync(join(official, "npm", "bin", "bb"), "utf8"),
      ).toContain("official");
    });
  },
);

function snapshotTree(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, name.name);
      if (name.isDirectory()) {
        entries[`${path}/`] = "";
        walk(path);
      } else {
        entries[path] = readFileSync(path, "utf8");
      }
    }
  };
  walk(root);
  return entries;
}

describe.skipIf(process.platform === "win32")(
  "machine installer refuses a service it did not write before it writes",
  () => {
    const LINUX_SERVICE = "bb-host-daemon-machine-getbb-app-host-test.service";
    const MACOS_SERVICE = "app.getbb.host-daemon.official-label.plist";

    function stubPlatform(fixture: Fixture, platform: "Darwin" | "Linux") {
      writeExecutable(
        join(fixture.binDir, "uname"),
        `#!/bin/sh\nprintf '%s\\n' ${platform}\n`,
      );
      const npmLog = join(fixture.root, "npm.log");
      writeExecutable(
        join(fixture.binDir, "npm"),
        `#!/bin/sh\nprintf '%s\\n' "$*" >>${JSON.stringify(npmLog)}\n`,
      );
      writeCurl(fixture, 404);
      return npmLog;
    }

    function writeLinuxService(fixture: Fixture, marked: boolean): string {
      const directory = join(fixture.homeDir, ".config", "systemd", "user");
      mkdirSync(directory, { recursive: true });
      const path = join(directory, LINUX_SERVICE);
      writeFileSync(
        path,
        `[Service]\nEnvironment="BB_DATA_DIR=${fixture.dataDir}"\n${marked ? 'Environment="BB_PRODUCT=vbb"\n' : ""}`,
      );
      return path;
    }

    function writeMacosService(fixture: Fixture, marked: boolean): string {
      const directory = join(fixture.homeDir, "Library", "LaunchAgents");
      mkdirSync(directory, { recursive: true });
      const path = join(directory, MACOS_SERVICE);
      writeFileSync(
        path,
        `<plist><dict><key>Label</key><string>app.getbb.host-daemon.official-label</string><key>EnvironmentVariables</key><dict><key>BB_DATA_DIR</key><string>${fixture.dataDir}</string>${marked ? "<key>BB_PRODUCT</key><string>vbb</string>" : ""}</dict></dict></plist>\n`,
      );
      return path;
    }

    const REFUSAL = (dataDir: string) =>
      `A machine service vbb did not write (official bb or an older build) uses this data dir (${dataDir}). Remove it there first, or use a separate data dir.`;

    it("leaves the data dir byte-unchanged and prints the systemctl removal commands on Linux", () => {
      const fixture = createFixture();
      const npmLog = stubPlatform(fixture, "Linux");
      writeFileSync(
        join(fixture.dataDir, "auth.json"),
        JSON.stringify({ hostId: "host-test", hostKey: "secret" }),
      );
      const service = writeLinuxService(fixture, false);
      const before = snapshotTree(fixture.dataDir);

      const result = runInstaller(fixture, { BB_INSTALL_SKIP_SERVICE: "0" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(REFUSAL(fixture.dataDir));
      expect(result.stderr).toContain(
        `systemctl --user disable --now '${LINUX_SERVICE}' && rm '${service}'`,
      );
      expect(snapshotTree(fixture.dataDir)).toEqual(before);
      expect(existsSync(join(fixture.dataDir, "vbb-machine"))).toBe(false);
      expect(existsSync(npmLog)).toBe(false);
      expect(existsSync(join(fixture.homeDir, ".local", "bin", "vbb"))).toBe(
        false,
      );
      expect(readFileSync(service, "utf8")).toContain("BB_DATA_DIR");
    });

    it("leaves the data dir byte-unchanged and prints the launchctl removal commands on macOS", () => {
      const fixture = createFixture();
      const npmLog = stubPlatform(fixture, "Darwin");
      const service = writeMacosService(fixture, false);
      const before = snapshotTree(fixture.dataDir);

      const result = runInstaller(fixture, { BB_INSTALL_SKIP_SERVICE: "0" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(REFUSAL(fixture.dataDir));
      expect(result.stderr).toContain(
        `launchctl bootout gui/${String(process.getuid?.())} '${service}' && rm '${service}'`,
      );
      expect(snapshotTree(fixture.dataDir)).toEqual(before);
      expect(existsSync(npmLog)).toBe(false);
    });

    it.each([
      ["Linux", writeLinuxService],
      ["Darwin", writeMacosService],
    ] as const)(
      "goes ahead on %s when the existing service carries the vbb marker",
      (platform, writeService) => {
        const fixture = createFixture();
        stubPlatform(fixture, platform);
        writeService(fixture, true);

        const result = runInstaller(fixture, { BB_INSTALL_SKIP_SERVICE: "0" });

        expect(result.stderr).not.toContain("vbb did not write");
        expect(existsSync(join(fixture.dataDir, "vbb-machine"))).toBe(true);
      },
    );

    it("ignores a service that belongs to another data dir", () => {
      const fixture = createFixture();
      stubPlatform(fixture, "Linux");
      const service = writeLinuxService(fixture, false);
      writeFileSync(
        service,
        '[Service]\nEnvironment="BB_DATA_DIR=/somewhere/else"\n',
      );

      const result = runInstaller(fixture, { BB_INSTALL_SKIP_SERVICE: "0" });

      expect(result.stderr).not.toContain("vbb did not write");
      expect(existsSync(join(fixture.dataDir, "vbb-machine"))).toBe(true);
    });
  },
);

describe("Windows installer fails closed", () => {
  interface WindowsModule {
    downloadPackage(args: {
      bootstrap: { headers: Record<string, string>; serverUrl: string };
      dataDir: string;
      npmPrefix: string;
    }): Promise<void>;
    refuseUnmarkedService(dataDir: string): void;
    runInstall(options: {
      bootstrapEnv: string;
      hostDaemonPort: null;
    }): Promise<void>;
  }

  function writeServiceRecord(
    dataDir: string,
    extra: Record<string, unknown>,
  ): string {
    const path = join(dataDir, "machine-service.json");
    writeFileSync(
      path,
      `${JSON.stringify(
        {
          hostDaemonPort: 40000,
          hostId: "host-test",
          npmPrefix: join(dataDir, "npm"),
          serverUrl: SERVER_URL,
          ...extra,
        },
        null,
        2,
      )}\n`,
    );
    return path;
  }

  const WINDOWS_REFUSAL = (dataDir: string) =>
    `A machine service vbb did not write (official bb or an older build) uses this data dir (${dataDir}). Remove it there first, or use a separate data dir.`;

  async function load(): Promise<WindowsModule> {
    return import(
      new URL("../../src/assets/install-machine-windows.mjs", import.meta.url)
        .href
    );
  }

  it("refuses a service record without the vbb product before it writes anything or stops the service", async () => {
    const fixture = createFixture();
    const record = writeServiceRecord(fixture.dataDir, {});
    const before = snapshotTree(fixture.dataDir);
    const { runInstall } = await load();
    const envName = "VBB_TEST_ENROLLMENT";
    const previousDataDir = process.env.BB_DATA_DIR;
    process.env.BB_DATA_DIR = fixture.dataDir;
    process.env[envName] = bundle();
    try {
      await expect(
        runInstall({ bootstrapEnv: envName, hostDaemonPort: null }),
      ).rejects.toThrow(WINDOWS_REFUSAL(fixture.dataDir));
    } finally {
      delete process.env[envName];
      if (previousDataDir === undefined) delete process.env.BB_DATA_DIR;
      else process.env.BB_DATA_DIR = previousDataDir;
    }
    expect(snapshotTree(fixture.dataDir)).toEqual(before);
    expect(existsSync(join(fixture.dataDir, "vbb-machine"))).toBe(false);
    expect(readFileSync(record, "utf8")).not.toContain("product");
  });

  it("prints only removal commands that act on this one service and skip the guarded installer", async () => {
    const fixture = createFixture();
    writeServiceRecord(fixture.dataDir, {});
    const { refuseUnmarkedService } = await load();
    let thrown: unknown;
    try {
      refuseUnmarkedService(fixture.dataDir);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    const details = (thrown as { details: string[] }).details;
    expect(details).toHaveLength(3);
    expect(details[0]).toContain(
      "reg.exe delete \"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\" /v bb-host-daemon-machine-getbb-app-host-test /f",
    );
    expect(details[1]).toContain(
      `Stop-Process -Id (Get-Content '${join(fixture.dataDir, "install-daemon.pid")}') -Force`,
    );
    expect(details[2]).toContain(
      `del "${join(fixture.dataDir, "machine-service.json")}"`,
    );
    for (const line of details) {
      expect(line).not.toContain("install-machine-windows");
      expect(line).not.toMatch(/--(?:uninstall|stop|start)\b/u);
      expect(line).not.toContain("node ");
    }
  });

  it("accepts a record carrying the vbb product and a data dir with no record", async () => {
    const fixture = createFixture();
    const { refuseUnmarkedService } = await load();
    expect(() => refuseUnmarkedService(fixture.dataDir)).not.toThrow();
    writeServiceRecord(fixture.dataDir, { product: "vbb" });
    expect(() => refuseUnmarkedService(fixture.dataDir)).not.toThrow();
    expect(() =>
      refuseUnmarkedService(join(fixture.root, "does-not-exist")),
    ).not.toThrow();
  });

  it.each([404, 500, 502])(
    "stops with the URL and HTTP %i instead of installing from the registry",
    async (status) => {
      const fixture = createFixture();
      const fetchMock = vi.fn(
        async () =>
          new Response(JSON.stringify({ message: "no artifact" }), { status }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const { downloadPackage } = await load();

      await expect(
        downloadPackage({
          bootstrap: { headers: {}, serverUrl: SERVER_URL },
          dataDir: fixture.dataDir,
          npmPrefix: join(fixture.root, "npm"),
        }),
      ).rejects.toThrow(
        `Could not download the server's bb-app package from ${PACKAGE_URL} (HTTP ${String(status)}). ${SERVER_HINT}`,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(existsSync(join(fixture.root, "npm"))).toBe(false);
    },
  );
});
