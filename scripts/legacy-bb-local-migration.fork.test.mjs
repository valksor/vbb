import assert from "node:assert/strict";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  LEGACY_LINKS_REMOVED_HINT,
  migrateLegacyBbLocal,
  parseLauncherPaths,
} from "./legacy-bb-local-migration.fork.mjs";

const MARKER =
  "Written by bb: runs the bb command of the bb installed on this computer.";

async function makeWorld(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vbb-legacy-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const world = {
    appSupportDir: path.join(root, "Library", "Application Support"),
    dataDir: path.join(root, "data"),
    homeDir: path.join(root, "home"),
    legacyApp: path.join(root, "Applications", "bb Local.app"),
    officialApp: path.join(root, "Applications", "bb.app"),
  };
  for (const app of [world.legacyApp, world.officialApp]) {
    await mkdir(path.join(app, "Contents", "Resources", "node"), {
      recursive: true,
    });
    await writeFile(path.join(app, "Contents", "Resources", "node", "run"), "");
    await writeFile(path.join(app, "Contents", "Resources", "entry.js"), "");
  }
  await mkdir(path.join(world.dataDir, "bin"), { recursive: true });
  await mkdir(path.join(world.homeDir, ".local", "bin"), { recursive: true });
  return world;
}

function launcherScript(app, marker = MARKER) {
  const quote = (value) => `'${value.replaceAll("'", `'"'"'`)}'`;
  return [
    "#!/bin/sh",
    `# ${marker}`,
    `data_dir=${quote("/data")}`,
    `runtime=${quote(path.join(app, "Contents", "Resources", "node", "run"))}`,
    `entry=${quote(path.join(app, "Contents", "Resources", "entry.js"))}`,
    'exec "$runtime" "$entry" "$@"',
    "",
  ].join("\n");
}

async function exists(target) {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

function migrate(world, overrides = {}) {
  const logs = [];
  const calls = [];
  return {
    calls,
    logs,
    run: () =>
      migrateLegacyBbLocal({
        appBundle: world.legacyApp,
        appSupportDir: world.appSupportDir,
        dataDir: world.dataDir,
        homeDir: world.homeDir,
        log: (line) => logs.push(line),
        now: new Date("2026-11-07T10:00:00.000Z"),
        quit: async () => calls.push("quit"),
        toName: "vbb Local",
        ...overrides,
      }),
  };
}

test("parses runtime and entry from a marked launcher script only", () => {
  assert.deepEqual(
    parseLauncherPaths(launcherScript("/Applications/bb Local.app")),
    [
      "/Applications/bb Local.app/Contents/Resources/node/run",
      "/Applications/bb Local.app/Contents/Resources/entry.js",
    ],
  );
  assert.deepEqual(
    parseLauncherPaths(launcherScript("/Applications/bb Local.app", "other")),
    [],
  );
  assert.deepEqual(
    parseLauncherPaths(
      `# ${MARKER}\nruntime='/a/it'"'"'s/run'\nentry="/b/e.js"\n`,
    ),
    ["/a/it's/run", "/b/e.js"],
  );
});

test("removes a script launcher that points into bb Local", async (t) => {
  const world = await makeWorld(t);
  const launcher = path.join(world.dataDir, "bin", "bb");
  await writeFile(launcher, launcherScript(world.legacyApp));
  const harness = migrate(world);

  const result = await harness.run();

  assert.equal(result.migrated, true);
  assert.equal(await exists(launcher), false);
  assert.ok(harness.logs.includes(LEGACY_LINKS_REMOVED_HINT));
});

test("keeps a script launcher that official bb.app wrote with the same marker", async (t) => {
  const world = await makeWorld(t);
  const launcher = path.join(world.dataDir, "bin", "bb");
  await writeFile(launcher, launcherScript(world.officialApp));
  const harness = migrate(world);

  await harness.run();

  assert.equal(await exists(launcher), true);
  assert.equal(harness.logs.includes(LEGACY_LINKS_REMOVED_HINT), false);
});

test("removes a symlink into bb Local and keeps one that points elsewhere", async (t) => {
  const world = await makeWorld(t);
  const link = path.join(world.homeDir, ".local", "bin", "bb");
  await symlink(
    path.join(world.legacyApp, "Contents", "Resources", "entry.js"),
    link,
  );
  const first = migrate(world);
  await first.run();
  assert.equal(await exists(link), false);
  assert.ok(first.logs.includes(LEGACY_LINKS_REMOVED_HINT));

  const other = await makeWorld(t);
  const otherLink = path.join(other.homeDir, ".local", "bin", "bb");
  await symlink(
    path.join(other.officialApp, "Contents", "Resources", "entry.js"),
    otherLink,
  );
  const second = migrate(other);
  await second.run();
  assert.equal(await exists(otherLink), true);
  assert.equal(second.logs.includes(LEGACY_LINKS_REMOVED_HINT), false);
});

test("is a no-op when bb Local.app is absent, and never quits anything", async (t) => {
  const world = await makeWorld(t);
  await rm(world.legacyApp, { recursive: true, force: true });
  const launcher = path.join(world.dataDir, "bin", "bb");
  await writeFile(launcher, launcherScript(world.legacyApp));
  const harness = migrate(world);

  const result = await harness.run();

  assert.deepEqual(result, { migrated: false });
  assert.deepEqual(harness.calls, []);
  assert.equal(await exists(launcher), true);
});

test("quits the app, then moves it to Trash", async (t) => {
  const world = await makeWorld(t);
  const events = [];
  const harness = migrate(world, {
    quit: async () => {
      events.push(`quit:${await exists(world.legacyApp)}`);
    },
  });

  const result = await harness.run();

  assert.deepEqual(events, ["quit:true"]);
  assert.equal(await exists(world.legacyApp), false);
  assert.equal(
    result.trashed,
    path.join(world.homeDir, ".Trash", "bb-local-legacy-2026-11-07T10-00-00-000Z.app"),
  );
  assert.equal(await exists(result.trashed), true);
  assert.equal(await exists(world.officialApp), true);
});

test("copies window state and server choice once, never over an existing file", async (t) => {
  const world = await makeWorld(t);
  const from = path.join(world.appSupportDir, "bb Local");
  const to = path.join(world.appSupportDir, "vbb Local");
  await mkdir(from, { recursive: true });
  await mkdir(to, { recursive: true });
  await writeFile(path.join(from, "window-state.json"), '{"from":"old"}');
  await writeFile(path.join(from, "server-target.json"), '{"target":"builtin"}');
  await writeFile(path.join(from, "connect-credential.bin"), "secret");
  await writeFile(path.join(to, "server-target.json"), '{"target":"kept"}');
  const harness = migrate(world);

  const result = await harness.run();

  assert.deepEqual(result.copied, ["window-state.json"]);
  assert.equal(
    await readFile(path.join(to, "window-state.json"), "utf8"),
    '{"from":"old"}',
  );
  assert.equal(
    await readFile(path.join(to, "server-target.json"), "utf8"),
    '{"target":"kept"}',
  );
  assert.equal(await exists(path.join(to, "connect-credential.bin")), false);
});

test("a failing quit leaves the app, the launchers and the user data untouched", async (t) => {
  const world = await makeWorld(t);
  const launcher = path.join(world.dataDir, "bin", "bb");
  await writeFile(launcher, launcherScript(world.legacyApp));
  const harness = migrate(world, {
    quit: async () => {
      throw new Error("bb Local did not stop");
    },
  });

  await assert.rejects(harness.run(), /did not stop/u);

  assert.equal(await exists(world.legacyApp), true);
  assert.equal(await exists(launcher), true);
});
