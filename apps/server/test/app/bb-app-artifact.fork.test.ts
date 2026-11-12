import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { hostToolchain } from "@bb/process-utils";
import { createBbAppArtifactService } from "../../src/services/install/bb-app-artifact.js";
import { createFullBbAppArtifactService } from "../../src/services/server-move/full-artifact.js";

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 120_000;
const HOST_DEPENDENCIES = [
  "@parcel/watcher",
  "fs-native-extensions",
  "node-pty",
  "pino",
  "pino-pretty",
  "pino-roll",
] as const;
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { force: true, recursive: true });
  }
});

async function writeFiles(
  root: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [relativePath, body] of Object.entries(files)) {
    const path = join(root, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
}

async function createVbbRoot(): Promise<{
  dataDir: string;
  root: string;
  serverEntry: string;
}> {
  const base = await mkdtemp(join(tmpdir(), "vbb-artifact-"));
  tempDirs.push(base);
  const dependencies: Record<string, string> = {};
  for (const name of HOST_DEPENDENCIES) {
    const stub = join(base, "stubs", name.replace(/\W/gu, "_"));
    await writeFiles(stub, {
      "index.js": "module.exports = {};\n",
      "package.json": JSON.stringify({
        name,
        version: "1.0.0",
        main: "index.js",
      }),
    });
    dependencies[name] = `file:${stub}`;
  }
  const root = join(base, "vbb-root");
  await writeFiles(root, {
    LICENSE: "MIT License\n\nCopyright (c) 2026 vbb contributors\n",
    "README.md": "# vbb\n",
    THIRD_PARTY_NOTICES: "notices\n",
    "app/dist/index.html": "<html></html>\n",
    "dist/bb-app.js": "#!/usr/bin/env node\nconsole.log('app');\n",
    "dist/bb-host-daemon.js": "#!/usr/bin/env node\n",
    "dist/bb-server.js": "#!/usr/bin/env node\n",
    "dist/bb.js": "#!/usr/bin/env node\nconsole.log('cli');\n",
    "dist/vbb.js": "#!/usr/bin/env node\nconsole.log('1.2.3-test');\n",
    "host-daemon/dist/bb": "#!/usr/bin/env node\n",
    "host-daemon/dist/bb-chunks/chunk-TEST.js": "export {};\n",
    "host-daemon/dist/bb-parcel-watcher-child.mjs": "",
    "host-daemon/dist/bb-plugin-host-worker.mjs": "",
    "host-daemon/dist/bb-provider-bridge-worker.mjs": "",
    "host-daemon/dist/bb.cmd": "",
    "host-daemon/dist/daemon-bundle.mjs": "",
    "host-daemon/dist/vbb": "#!/usr/bin/env node\n",
    "host-daemon/dist/vbb.cmd": "",
    "package.json": JSON.stringify({
      name: "@valksor/vbb",
      version: "1.2.3-test",
      type: "module",
      os: ["darwin", "linux"],
      engines: { node: ">=22.19.0" },
      dependencies,
      bin: {
        vbb: "dist/vbb.js",
        "vbb-host-daemon": "dist/bb-host-daemon.js",
        "vbb-server": "dist/bb-server.js",
      },
      files: [
        "app/dist",
        "dist",
        "host-daemon/dist",
        "server/dist",
        "README.md",
        "LICENSE",
        "THIRD_PARTY_NOTICES",
      ],
      publishConfig: { access: "public" },
    }),
    "server/dist/index.js": "export {};\n",
    "server/dist/server.js": "export {};\n",
  });
  return {
    dataDir: join(base, "data"),
    root,
    serverEntry: join(root, "server", "dist", "server.js"),
  };
}

async function listTarball(path: string): Promise<string[]> {
  return (await execFileAsync("tar", ["-tzf", path])).stdout.split(/\r?\n/u);
}

async function packedPackageJson(path: string): Promise<{
  bin: Record<string, string>;
  files: string[];
  name: string;
}> {
  const { stdout } = await execFileAsync("tar", [
    "-xOzf",
    path,
    "package/package.json",
  ]);
  return JSON.parse(stdout);
}

async function installGlobally(tarball: string, prefix: string): Promise<void> {
  const npm = hostToolchain.command(
    hostToolchain.node(),
    [hostToolchain.bundledNpmCli()],
    { env: hostToolchain.environment() },
  );
  await execFileAsync(
    npm.command,
    [
      ...npm.args,
      "install",
      "-g",
      "--prefix",
      prefix,
      "--ignore-scripts",
      "--offline",
      "--no-audit",
      "--no-fund",
      tarball,
    ],
    { env: { ...process.env, ...hostToolchain.environment() } },
  );
}

describe("artifacts packed from an @valksor/vbb root", () => {
  it(
    "names the host artifact bb-app, installs for old daemons, and runs bin/vbb --version",
    async () => {
      const fixture = await createVbbRoot();
      const service = createBbAppArtifactService({
        dataDir: fixture.dataDir,
        serverEntryUrl: pathToFileURL(fixture.serverEntry).href,
      });

      const artifact = await service.getArtifact();

      const packageJson = await packedPackageJson(artifact.path);
      expect(packageJson.name).toBe("bb-app");
      expect(packageJson.bin).toMatchObject({
        "bb-app": "dist/bb-app.js",
        bb: "dist/bb.js",
        vbb: "dist/vbb.js",
      });
      expect(packageJson.files).toEqual(
        expect.arrayContaining(["LICENSE", "THIRD_PARTY_NOTICES"]),
      );
      const listing = await listTarball(artifact.path);
      expect(listing).toEqual(
        expect.arrayContaining([
          "package/LICENSE",
          "package/THIRD_PARTY_NOTICES",
          "package/dist/vbb.js",
          "package/host-daemon/dist/vbb",
          "package/host-daemon/dist/vbb.cmd",
        ]),
      );

      const prefix = join(dirname(fixture.dataDir), "machine-prefix");
      await installGlobally(artifact.path, prefix);
      expect(existsSync(join(prefix, "bin", "bb-app"))).toBe(true);
      expect(
        existsSync(
          join(
            prefix,
            "lib",
            "node_modules",
            "bb-app",
            "host-daemon",
            "dist",
            "daemon-bundle.mjs",
          ),
        ),
      ).toBe(true);
      const version = await execFileAsync(process.execPath, [
        join(prefix, "bin", "vbb"),
        "--version",
      ]);
      expect(version.stdout.trim()).toBe("1.2.3-test");
    },
    TIMEOUT_MS,
  );

  it(
    "names the server-move artifact bb-app with the bb-app bin and the old daemon's files",
    async () => {
      const fixture = await createVbbRoot();
      const service = createFullBbAppArtifactService({
        dataDir: fixture.dataDir,
        serverEntryUrl: pathToFileURL(fixture.serverEntry).href,
      });

      const artifact = await service.build();

      const packageJson = await packedPackageJson(artifact.path);
      expect(packageJson.name).toBe("bb-app");
      expect(packageJson.bin["bb-app"]).toBe("dist/bb-app.js");
      expect(packageJson.bin.vbb).toBe("dist/vbb.js");
      expect(packageJson).not.toHaveProperty("publishConfig");
      const listing = await listTarball(artifact.path);
      expect(listing).toEqual(
        expect.arrayContaining([
          "package/LICENSE",
          "package/THIRD_PARTY_NOTICES",
        ]),
      );
      expect(
        await readFile(join(fixture.root, "package.json"), "utf8"),
      ).toContain('"@valksor/vbb"');

      const prefix = join(dirname(fixture.dataDir), "move-prefix");
      await installGlobally(artifact.path, prefix);
      const packageRoot = join(prefix, "lib", "node_modules", "bb-app");
      for (const required of [
        "dist/bb-app.js",
        "dist/bb-server.js",
        "server/dist/index.js",
        "app/dist/index.html",
      ]) {
        expect(existsSync(join(packageRoot, required)), required).toBe(true);
      }
      expect(existsSync(join(prefix, "bin", "bb-app"))).toBe(true);
      const version = await execFileAsync(process.execPath, [
        join(prefix, "bin", "vbb"),
        "--version",
      ]);
      expect(version.stdout.trim()).toBe("1.2.3-test");
    },
    TIMEOUT_MS,
  );

  it("accepts a root that is already named bb-app unchanged", async () => {
    const fixture = await createVbbRoot();
    const path = join(fixture.root, "package.json");
    const original = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...original, name: "bb-app" }));
    const service = createBbAppArtifactService({
      dataDir: fixture.dataDir,
      serverEntryUrl: pathToFileURL(fixture.serverEntry).href,
    });

    expect(
      (await packedPackageJson((await service.getArtifact()).path)).name,
    ).toBe("bb-app");
  });
});
