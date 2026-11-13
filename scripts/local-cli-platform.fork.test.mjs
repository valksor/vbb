import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertCliBootstrapInactive,
  cliLockCommand,
  cliPortHasListener,
  cliProcessCwd,
  cliServiceStatus,
  controlCliService,
  createCliLaunchdPlist,
  parseCliServiceEnvironment,
  resolveCliServicePort,
} from "./local-cli-platform.fork.mjs";

void test("bootstrap rejects active services, processes, listeners, and probe errors", () => {
  const results = {
    launchctl: { status: 113, stdout: "", stderr: "Could not find service" },
    pgrep: { status: 1, stdout: "", stderr: "" },
    "/usr/sbin/lsof": { status: 1, stdout: "", stderr: "" },
  };
  const input = {
    platform: "darwin",
    uid: 501,
    port: 38986,
    execute: (command) => results[command],
  };
  assert.doesNotThrow(() => assertCliBootstrapInactive(input));
  results.launchctl = {
    status: 0,
    stdout: "state = running\npid = 123",
    stderr: "",
  };
  assert.throws(
    () => assertCliBootstrapInactive(input),
    /macOS CLI service to be unloaded/u,
  );
  results.launchctl = {
    status: 113,
    stdout: "",
    stderr: "Could not find service",
  };
  results.pgrep = { status: 0, stdout: "123", stderr: "" };
  assert.throws(() => assertCliBootstrapInactive(input), /running BB process/u);
  results.pgrep = { status: 2, stdout: "", stderr: "error" };
  assert.throws(() => assertCliBootstrapInactive(input), /could not verify/u);
  results.pgrep = { status: 1, stdout: "", stderr: "Permission denied" };
  assert.throws(() => assertCliBootstrapInactive(input), /could not verify/u);
  results.pgrep = { status: 1, stdout: "", stderr: "" };
  results["/usr/sbin/lsof"] = {
    status: 0,
    stdout: "p123\nn127.0.0.1:38986",
    stderr: "",
  };
  assert.throws(
    () => assertCliBootstrapInactive(input),
    /server-port listener/u,
  );
  results["/usr/sbin/lsof"] = {
    status: 1,
    stdout: "",
    stderr: "Permission denied",
  };
  assert.throws(() => assertCliBootstrapInactive(input), /command failed/u);
  results.launchctl = { status: 113, stdout: "", stderr: "permission denied" };
  assert.throws(() => assertCliBootstrapInactive(input), /command failed/u);
});

void test("environment records preserve values and reject malformed input", () => {
  const env = parseCliServiceEnvironment(
    'BB_DATA_DIR="/tmp/a b"\nBB_SERVER_PORT=38886\n# note\n',
  );
  assert.equal(env.BB_DATA_DIR, "/tmp/a b");
  assert.equal(env.BB_SERVER_PORT, "38886");
  assert.equal(
    parseCliServiceEnvironment("BB_DATA_DIR=x\nBB_DATA_DIR=y\n").BB_DATA_DIR,
    "y",
  );
  assert.equal(
    parseCliServiceEnvironment("OTHER=hello world\n").OTHER,
    "hello world",
  );
  assert.equal(parseCliServiceEnvironment("OTHER=hello\r\n").OTHER, "hello");
  assert.equal(
    parseCliServiceEnvironment("OTHER='line one\nBB_DATA_DIR=not-a-record'\n")
      .OTHER,
    "line one\nBB_DATA_DIR=not-a-record",
  );
  assert.throws(
    () => parseCliServiceEnvironment("not an assignment\n"),
    /invalid/u,
  );
  assert.equal(resolveCliServicePort({}, "BB_SERVER_PORT=38886\n"), "38886");
  assert.equal(
    resolveCliServicePort(
      { BB_SERVER_PORT: "40000" },
      "BB_SERVER_PORT=38886\n",
    ),
    "40000",
  );
});

void test(
  "launchd plist keeps arguments separate and escapes XML",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bb-cli-plist-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const plistPath = path.join(dir, "job.plist");
    const plist = createCliLaunchdPlist({
      homeDir: "/tmp/home & test",
      dataDir: "/tmp/data <x>",
      stateDir: "/tmp/state",
      nodePath: "/tmp/node",
      environment: { BB_SERVER_PORT: "38886" },
    });
    await writeFile(plistPath, plist);
    const result = spawnSync("/usr/bin/plutil", ["-lint", plistPath], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(plist, /\/tmp\/data &lt;x&gt;/u);
    assert.match(plist, /<key>RunAtLoad<\/key><true\/>/u);
    assert.match(
      plist,
      /<string>--data-dir<\/string>\s*<string>\/tmp\/data &lt;x&gt;<\/string>/u,
    );
  },
);

void test("launchd control dispatches start, stop and restart", () => {
  const calls = [];
  let registered = false;
  const execute = (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "print")
      return registered
        ? { status: 0, stdout: "state = running\npid = 42", stderr: "" }
        : { status: 113, stdout: "", stderr: "Could not find service" };
    if (args[0] === "bootstrap") registered = true;
    if (args[0] === "bootout") registered = false;
    return { status: 0, stdout: "", stderr: "" };
  };
  const input = {
    platform: "darwin",
    uid: 501,
    plistPath: "/tmp/fixture.plist",
    execute,
  };
  controlCliService({ ...input, action: "start" });
  assert.deepEqual(
    calls.map((call) => call[1]),
    ["print", "bootstrap"],
  );
  calls.length = 0;
  controlCliService({ ...input, action: "restart" });
  assert.deepEqual(
    calls.map((call) => call[1]),
    ["print", "bootout", "bootstrap"],
  );
  calls.length = 0;
  controlCliService({ ...input, action: "stop" });
  assert.deepEqual(
    calls.map((call) => call[1]),
    ["print", "bootout"],
  );
  assert.throws(
    () =>
      cliServiceStatus({
        ...input,
        execute: () => ({
          status: 113,
          stdout: "",
          stderr: "permission denied",
        }),
      }),
    /command failed/u,
  );
  assert.throws(
    () =>
      cliServiceStatus({
        ...input,
        execute: () => ({ status: 0, stdout: "state = running", stderr: "" }),
      }),
    /status is invalid/u,
  );
  assert.deepEqual(
    cliServiceStatus({
      ...input,
      execute: () => ({ status: 0, stdout: "state = not running", stderr: "" }),
    }),
    { registered: true, pid: null },
  );
});

void test("launchd start leaves a running job alone and starts an idle job without force", () => {
  let state = "state = running\npid = 42";
  const calls = [];
  const execute = (command, args) => {
    calls.push(args);
    return args[0] === "print"
      ? { status: 0, stdout: state, stderr: "" }
      : { status: 0, stdout: "", stderr: "" };
  };
  const input = {
    platform: "darwin",
    uid: 501,
    plistPath: "/tmp/fixture.plist",
    execute,
    action: "start",
  };
  controlCliService(input);
  assert.deepEqual(
    calls.map((args) => args[0]),
    ["print"],
  );
  calls.length = 0;
  state = "state = not running";
  controlCliService(input);
  assert.deepEqual(calls, [
    ["print", "gui/501/app.vbb.local-cli"],
    ["kickstart", "gui/501/app.vbb.local-cli"],
  ]);
});

for (const state of ["waiting", "spawn scheduled", "throttled"]) {
  void test(`bootstrap rejects a registered macOS job in ${state} state`, () => {
    const execute = (command) =>
      command === "launchctl"
        ? { status: 0, stdout: `state = ${state}`, stderr: "" }
        : { status: 1, stdout: "", stderr: "" };
    assert.throws(
      () =>
        assertCliBootstrapInactive({
          platform: "darwin",
          uid: 501,
          port: 38986,
          execute,
        }),
      /macOS CLI service to be unloaded/u,
    );
  });
}

void test("bootstrap accepts only explicit inactive or failed Linux service states", () => {
  let service = { status: 3, stdout: "inactive", stderr: "" };
  const execute = (command, args) => {
    if (command === "systemctl") {
      assert.deepEqual(args, ["--user", "is-active", "bb-local.service"]);
      return service;
    }
    return command === "pgrep"
      ? { status: 1, stdout: "", stderr: "" }
      : {
          status: 0,
          stdout: "State Recv-Q Send-Q Local Address:Port Peer Address:Port",
          stderr: "",
        };
  };
  const input = { platform: "linux", uid: 501, port: 38986, execute };
  for (const state of ["inactive", "failed"]) {
    service = { status: 3, stdout: state, stderr: "" };
    assert.doesNotThrow(() => assertCliBootstrapInactive(input));
  }
  service = { status: 0, stdout: "active", stderr: "" };
  assert.throws(
    () => assertCliBootstrapInactive(input),
    /service to be inactive/u,
  );
  for (const [status, state, stderr] of [
    [3, "activating", ""],
    [3, "deactivating", ""],
    [4, "unknown", ""],
    [3, "", ""],
    [3, "inactive", "Permission denied"],
    [1, "", "error"],
  ]) {
    service = { status, stdout: state, stderr };
    assert.throws(
      () => assertCliBootstrapInactive(input),
      /Bootstrap could not verify an inactive host:/u,
    );
  }
});

void test(
  "macOS cwd probe resolves the actual process cwd",
  { skip: process.platform !== "darwin" },
  async () => {
    const execute = (command, args) => {
      const result = spawnSync(command, args, { encoding: "utf8" });
      return {
        status: result.status,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
      };
    };
    assert.equal(
      await cliProcessCwd({ platform: "darwin", pid: process.pid, execute }),
      await realpath(process.cwd()),
    );
    await assert.rejects(
      () =>
        cliProcessCwd({
          platform: "darwin",
          pid: process.pid,
          execute: () => ({ status: 0, stdout: "bad", stderr: "" }),
        }),
      /invalid/u,
    );
  },
);

void test("listener probe distinguishes absence from errors", () => {
  const probe = (result) =>
    cliPortHasListener({
      platform: "darwin",
      port: 38986,
      execute: () => result,
    });
  assert.equal(probe({ status: 1, stdout: "", stderr: "" }), false);
  assert.equal(
    probe({ status: 0, stdout: "p123\nn127.0.0.1:38986", stderr: "" }),
    true,
  );
  assert.throws(
    () => probe({ status: 1, stdout: "", stderr: "Permission denied" }),
    /command failed/u,
  );
  assert.throws(
    () => probe({ status: 0, stdout: "unexpected", stderr: "" }),
    /invalid/u,
  );
});

void test(
  "lockf holds the lock across the child and allows reuse",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bb-cli-lock-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const lock = path.join(dir, "update.lock");
    const holder = spawn("/usr/bin/lockf", [
      "-k",
      "-t",
      "0",
      lock,
      process.execPath,
      "-e",
      "process.stdout.write('ready'); process.stdin.resume(); process.stdin.on('end', () => process.exit(0))",
    ]);
    t.after(() => holder.kill());
    await new Promise((resolve, reject) => {
      holder.stdout.once("data", resolve);
      holder.once("error", reject);
      holder.once("exit", (code) => reject(new Error(`holder exited ${code}`)));
    });
    const command = cliLockCommand({
      platform: "darwin",
      lockPath: lock,
      nodePath: process.execPath,
      scriptPath: "-e",
      argv: ["process.exit(0)"],
    });
    assert.equal(spawnSync(command.executable, command.args).status, 75);
    const exited = new Promise((resolve) => holder.once("exit", resolve));
    holder.stdin.end();
    await exited;
    assert.equal(spawnSync(command.executable, command.args).status, 0);
  },
);
