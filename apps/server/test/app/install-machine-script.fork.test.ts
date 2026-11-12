import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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

describe("Windows installer fails closed", () => {
  interface WindowsModule {
    downloadPackage(args: {
      bootstrap: { headers: Record<string, string>; serverUrl: string };
      dataDir: string;
      npmPrefix: string;
    }): Promise<void>;
  }

  async function load(): Promise<WindowsModule> {
    return import(
      new URL("../../src/assets/install-machine-windows.mjs", import.meta.url)
        .href
    );
  }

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
