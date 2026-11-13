import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  canonicalizeExistingDataDir,
  createEnvironmentFile,
  createSystemdUnit,
  lingeringRemediation,
  parseInstallArgs,
  installLocalCliService,
} from "./install-local-cli-service.fork.mjs";

void test(
  "fixture: launchd installer registers only a complete active release",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-cli-install-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const calls = [];
    const execute = (command, args) => {
      calls.push([command, ...args]);
      if (command === "/usr/bin/plutil") {
        const result = spawnSync(command, args, { encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
        return { status: 0, stdout: result.stdout, stderr: result.stderr };
      }
      if (args[0] === "print")
        return { status: 113, stdout: "", stderr: "Could not find service" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const config = path.join(root, ".config/bb-local");
    await mkdir(config, { recursive: true });
    const customData = path.join(root, "existing data");
    await writeFile(
      path.join(config, "environment"),
      `BB_DATA_DIR=${JSON.stringify(customData)}\nBB_SERVER_PORT=38886\nOTHER_VALUE=kept\n`,
    );
    const runtime = {
      platform: "darwin",
      architecture: "arm64",
      homeDir: root,
      uid: 501,
      execute,
    };
    const release = path.join(root, ".local/share/bb-local/releases/abc");
    await mkdir(release, { recursive: true });
    await writeFile(
      path.join(release, ".bb-vps-release.json"),
      JSON.stringify({ commit: "abc", complete: false }),
    );
    await symlink(release, path.join(root, ".local/share/bb-local/current"));
    await installLocalCliService([], runtime);
    assert.equal(
      calls.some((call) => call[1] === "bootstrap"),
      false,
    );
    const environment = await readFile(
      path.join(config, "environment"),
      "utf8",
    );
    assert.match(environment, /BB_SERVER_PORT=38886/u);
    assert.match(environment, /OTHER_VALUE=kept/u);
    assert.match(environment, /existing data/u);
    const plist = await readFile(
      path.join(root, "Library/LaunchAgents/app.vbb.local-cli.plist"),
      "utf8",
    );
    assert.equal(
      (await stat(path.join(config, "environment"))).mode & 0o777,
      0o600,
    );
    assert.equal(
      (
        await stat(
          path.join(root, "Library/LaunchAgents/app.vbb.local-cli.plist"),
        )
      ).mode & 0o777,
      0o600,
    );
    assert.match(plist, /<key>BB_SERVER_PORT<\/key><string>38886<\/string>/u);
    await writeFile(
      path.join(release, ".bb-vps-release.json"),
      JSON.stringify({ commit: "abc", complete: true }),
    );
    await installLocalCliService([], runtime);
    assert.equal(calls.filter((call) => call[1] === "bootstrap").length, 1);
    await writeFile(path.join(config, "environment"), "invalid record\n");
    await assert.rejects(
      () => installLocalCliService([], runtime),
      /environment is invalid/u,
    );
    assert.equal(
      await readFile(path.join(config, "environment"), "utf8"),
      "invalid record\n",
    );
  },
);

void test("pure: service installer accepts only an absolute data directory", () => {
  assert.deepEqual(parseInstallArgs(["--data-dir", "/srv/bb"]), {
    dataDir: "/srv/bb",
  });
  assert.throws(() => parseInstallArgs(["--data-dir", "data"]), /absolute/u);
});

void test("fixture: service installer canonicalizes a symlinked data directory", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "bb-cli-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, "target");
  const linked = path.join(root, "linked");
  await mkdir(target);
  await symlink(target, linked);

  assert.equal(
    await canonicalizeExistingDataDir(linked),
    await realpath(target),
  );
});

void test("pure: unit launches the current release with writable home workspaces", () => {
  const unit = createSystemdUnit({
    homeDir: "/home/alice",
    dataDir: "/srv/bb",
    stateDir: "/home/alice/.local/state/bb-local",
    nodePath: "/home/alice/.nvm/versions/node/v26/bin/node",
  });
  assert.match(unit, /EnvironmentFile=%h\/.config\/bb-local\/environment/u);
  assert.match(
    unit,
    /ExecStart="\/home\/alice\/\.nvm\/versions\/node\/v26\/bin\/node" %h\/.local\/share\/bb-local\/current\/packages\/bb-app\/dist\/bb-app\.js/u,
  );
  assert.match(unit, /--server-bind-host 127\.0\.0\.1/u);
  assert.match(unit, /ProtectSystem=full/u);
  assert.doesNotMatch(unit, /^ProtectHome=/mu);
  assert.match(unit, /ReadOnlyPaths=%h\/.local\/share\/bb-local\/releases/u);
  assert.match(
    unit,
    /ReadWritePaths="\/srv\/bb" "\/home\/alice\/\.local\/state\/bb-local"/u,
  );
});

void test(
  "fixture: systemd service policy writes a representative home checkout",
  {
    skip:
      process.platform !== "linux" ||
      (process.env.BB_CLI_SYSTEMD_INTEGRATION ??
        process.env.BB_VPS_SYSTEMD_INTEGRATION) !== "1",
  },
  async (t) => {
    const root = await mkdtemp(path.join(homedir(), ".bb-cli-systemd-test-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const checkout = path.join(root, "projects", "app");
    const target = path.join(checkout, "service-edit.txt");
    await mkdir(checkout, { recursive: true });
    const unit = createSystemdUnit({
      homeDir: homedir(),
      dataDir: path.join(root, "data"),
      stateDir: path.join(root, "state"),
      nodePath: process.execPath,
    });
    const protectSystem = unit.match(/^ProtectSystem=.*$/mu)?.[0];
    assert.equal(protectSystem, "ProtectSystem=full");
    const result = spawnSync(
      "systemd-run",
      [
        "--user",
        "--wait",
        "--collect",
        "--quiet",
        `--property=${protectSystem}`,
        "--property=NoNewPrivileges=yes",
        "--property=PrivateTmp=yes",
        process.execPath,
        "-e",
        "import('node:fs/promises').then(({writeFile}) => writeFile(process.argv[1], 'edited'))",
        target,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(await readFile(target, "utf8"), "edited");
  },
);

void test("pure: environment and lingering diagnostics are copy-pasteable", () => {
  assert.equal(createEnvironmentFile("/srv/bb"), 'BB_DATA_DIR="/srv/bb"\n');
  assert.equal(
    createEnvironmentFile("/srv/bb data"),
    'BB_DATA_DIR="/srv/bb data"\n',
  );
  assert.match(
    createSystemdUnit({
      homeDir: "/home/alice",
      dataDir: "/srv/bb data",
      stateDir: "/home/alice/.local/state/bb local",
      nodePath: "/home/alice/.local/node path/bin/node",
    }),
    /ReadWritePaths="\/srv\/bb data" "\/home\/alice\/\.local\/state\/bb local"/u,
  );
  assert.equal(
    lingeringRemediation("alice"),
    "sudo loginctl enable-linger alice",
  );
});

void test("fixture: Linux reinstall preserves the service environment", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "bb-cli-linux-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = path.join(root, ".config", "bb-local");
  await mkdir(config, { recursive: true });
  const customData = path.join(root, "custom-data");
  const environmentPath = path.join(config, "environment");
  await writeFile(
    environmentPath,
    `BB_DATA_DIR=${JSON.stringify(customData)}\nBB_SERVER_PORT=38886\nOTHER=kept\n`,
  );
  const commands = [];
  const execute = (command, args) => {
    commands.push([command, ...args]);
    return { status: 0, stdout: "yes", stderr: "" };
  };
  await installLocalCliService([], {
    platform: "linux",
    architecture: "x64",
    homeDir: root,
    execute,
  });
  const environment = await readFile(environmentPath, "utf8");
  assert.match(environment, /BB_SERVER_PORT=38886/u);
  assert.match(environment, /OTHER=kept/u);
  assert.match(environment, /custom-data/u);
  assert.ok(
    commands.some((call) => call[0] === "systemctl" && call[2] === "enable"),
  );
  await writeFile(environmentPath, "not valid\n");
  await assert.rejects(
    () =>
      installLocalCliService([], {
        platform: "linux",
        architecture: "x64",
        homeDir: root,
        execute,
      }),
    /environment is invalid/u,
  );
  assert.equal(await readFile(environmentPath, "utf8"), "not valid\n");
});

void test(
  "fixture: launchd reinstall does not stop a registered job",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-cli-reinstall-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const actions = [];
    const execute = (command, args) => {
      if (command === "/usr/bin/plutil") {
        const result = spawnSync(command, args, { encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
        return { status: 0, stdout: result.stdout, stderr: result.stderr };
      }
      actions.push(args[0]);
      if (args[0] === "print")
        return { status: 0, stdout: "state = running\npid = 42", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    await installLocalCliService([], {
      platform: "darwin",
      architecture: "arm64",
      homeDir: root,
      uid: 501,
      execute,
    });
    assert.deepEqual(actions, ["print"]);
  },
);
