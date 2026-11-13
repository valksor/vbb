import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  checkLettlandSeed,
  deriveManifestId,
  isMitCompatibleLicense,
  parseSeedList,
} from "./check-lettland-seed.fork.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "check-lettland-seed.fork.mjs",
);
const shippedListPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "plugins",
  "lettland-seed.fork.json",
);
const scratch = [];

after(() => {
  for (const dir of scratch) rmSync(dir, { force: true, recursive: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "vbb-lettland-check-test-"));
  scratch.push(dir);
  return dir;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function writePlugin(repo, dirName, packageJson, { lockfile = true } = {}) {
  const dir = join(repo, "plugins", dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(packageJson));
  if (lockfile) {
    writeFileSync(join(dir, "package-lock.json"), '{"lockfileVersion":3}\n');
  }
}

function createRepo(plugins, { withoutLockfile = [] } = {}) {
  const repo = join(tempDir(), "collection");
  mkdirSync(join(repo, ".bb"), { recursive: true });
  git(repo, "init", "-q", "-b", "master");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  for (const [name, packageJson] of Object.entries(plugins)) {
    writePlugin(repo, name, packageJson, {
      lockfile: !withoutLockfile.includes(name),
    });
  }
  writeFileSync(
    join(repo, ".bb", "plugins.json"),
    JSON.stringify({
      schemaVersion: 1,
      name: "fixture",
      plugins: Object.keys(plugins).map((name) => ({
        name,
        source: `./plugins/${name}`,
      })),
    }),
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  return { repo, sha: git(repo, "rev-parse", "HEAD") };
}

function writeList(plugins) {
  const listPath = join(tempDir(), "list.json");
  writeFileSync(
    listPath,
    JSON.stringify({ plugins, schemaVersion: 1, ref: "master" }),
  );
  return listPath;
}

void describe("license and id rules", () => {
  void it("accepts permissive licenses and SPDX expressions, rejects the rest", () => {
    for (const license of [
      "MIT",
      "BSD-2-Clause",
      "Apache-2.0",
      "ISC",
      "(MIT OR GPL-3.0-only)",
      "MIT AND BSD-3-Clause",
      "(MIT AND ISC) OR GPL-3.0-only",
      "GPL-3.0-only OR (MIT AND (ISC OR GPL-2.0-only))",
      "((MIT))",
      "MIT OR (GPL-3.0-only AND ISC) AND GPL-2.0-only",
    ]) {
      assert.equal(isMitCompatibleLicense(license), true, license);
    }
    for (const license of [
      "GPL-3.0-only",
      "AGPL-3.0-or-later",
      "MIT AND GPL-3.0-only",
      "(MIT OR GPL-3.0-only) AND GPL-3.0-only",
      "GPL-3.0-only AND (MIT OR ISC)",
      "(GPL-3.0-only AND ISC) OR GPL-2.0-only",
      "(MIT",
      "MIT)",
      "MIT OR",
      "AND MIT",
      "MIT ISC",
      "()",
      "MIT WITH",
      "UNLICENSED",
      "SEE LICENSE IN LICENSE",
      "",
      undefined,
      42,
    ]) {
      assert.equal(isMitCompatibleLicense(license), false, String(license));
    }
  });

  void it("derives the manifest id the way the server does", () => {
    assert.equal(
      deriveManifestId("@lettland/bb-plugin-tasks-fork"),
      "tasks-fork",
    );
    assert.equal(deriveManifestId("bb-plugin-Foo_Bar"), "foo-bar");
    assert.equal(deriveManifestId("plain"), "plain");
  });
});

void describe("seed list parsing", () => {
  void it("rejects a fixed commit, other branches, duplicate names, and an empty list", () => {
    const base = { plugins: ["a"], schemaVersion: 1, ref: "master" };
    assert.deepEqual(parseSeedList(JSON.stringify(base)), {
      plugins: ["a"],
      ref: "master",
    });
    for (const invalid of [
      { ...base, ref: "a".repeat(40) },
      { ...base, ref: "main" },
      { ...base, plugins: ["a", "a"] },
      { ...base, plugins: [] },
      { ...base, plugins: ["A b"] },
      { ...base, schemaVersion: 2 },
      { ...base, sha: "a".repeat(40) },
    ])
      assert.throws(() => parseSeedList(JSON.stringify(invalid)));
  });

  void it("accepts the list shipped in the repository", () => {
    const parsed = parseSeedList(readFileSync(shippedListPath, "utf8"));
    assert.equal(parsed.ref, "master");
  });
});

void describe("checkLettlandSeed against a local repository", () => {
  const good = (id, license = "MIT") => ({
    name: `@fixture/bb-plugin-${id}`,
    version: "1.0.0",
    license,
  });

  void it("passes when every listed plugin has a compatible license and its own id", async () => {
    const { repo, sha } = createRepo({
      alpha: good("alpha"),
      beta: good("beta", "(MIT OR Apache-2.0)"),
    });

    const { results } = await checkLettlandSeed({
      listPath: writeList(["alpha", "beta"]),
      repository: repo,
    });

    assert.deepEqual(
      results.map(({ name, ok }) => [name, ok]),
      [
        ["alpha", true],
        ["beta", true],
      ],
    );
  });

  void it("fails a plugin whose manifest id differs from its listed name", async () => {
    const { repo, sha } = createRepo({
      alpha: { ...good("alpha"), name: "@fixture/bb-plugin-other" },
    });

    const { results } = await checkLettlandSeed({
      listPath: writeList(["alpha"]),
      repository: repo,
    });

    assert.equal(results[0].ok, false);
    assert.match(results[0].problem, /manifest id is "other".*not "alpha"/u);
  });

  void it("fails an incompatible or missing license", async () => {
    const { repo, sha } = createRepo({
      alpha: good("alpha", "GPL-3.0-only"),
      beta: { name: "@fixture/bb-plugin-beta", version: "1.0.0" },
    });

    const { results } = await checkLettlandSeed({
      listPath: writeList(["alpha", "beta"]),
      repository: repo,
    });

    assert.equal(results[0].ok, false);
    assert.match(
      results[0].problem,
      /license "GPL-3\.0-only" is not MIT-compatible/u,
    );
    assert.equal(results[1].ok, false);
    assert.match(results[1].problem, /license "undefined"/u);
  });

  void it("fails a plugin with no package-lock.json at the resolved commit and passes the one that has it", async () => {
    const { repo, sha } = createRepo(
      { alpha: good("alpha"), beta: good("beta") },
      { withoutLockfile: ["beta"] },
    );

    const { results } = await checkLettlandSeed({
      listPath: writeList(["alpha", "beta"]),
      repository: repo,
    });

    assert.equal(results[0].ok, true);
    assert.equal(results[1].ok, false);
    assert.match(
      results[1].problem,
      /no package-lock\.json at \.\/plugins\/beta/u,
    );
  });

  void it("checks the latest committed master, ignoring uncommitted changes", async () => {
    const { repo } = createRepo({ alpha: good("alpha") });
    git(repo, "rm", "-q", "plugins/alpha/package-lock.json");
    const before = await checkLettlandSeed({
      listPath: writeList(["alpha"]),
      repository: repo,
    });
    assert.equal(before.results[0].ok, true);
    git(repo, "commit", "-qm", "drop the lockfile");
    const after = await checkLettlandSeed({
      listPath: writeList(["alpha"]),
      repository: repo,
    });
    assert.equal(after.results[0].ok, false);
    assert.equal(after.sha, git(repo, "rev-parse", "master"));
  });

  void it("reports every problem of a plugin together", async () => {
    const { repo, sha } = createRepo(
      { alpha: good("alpha", "GPL-3.0-only") },
      { withoutLockfile: ["alpha"] },
    );

    const { results } = await checkLettlandSeed({
      listPath: writeList(["alpha"]),
      repository: repo,
    });

    assert.match(
      results[0].problem,
      /no package-lock\.json.*; license "GPL-3\.0-only"/u,
    );
  });

  void it("fails a listed name the manifest does not contain", async () => {
    const { repo, sha } = createRepo({ alpha: good("alpha") });

    const { results } = await checkLettlandSeed({
      listPath: writeList(["alpha", "ghost"]),
      repository: repo,
    });

    assert.equal(results[1].ok, false);
    assert.match(results[1].problem, /not listed in \.bb\/plugins\.json/u);
  });

  void it("checks master even when HEAD is on another branch", async () => {
    const { repo, sha } = createRepo({ alpha: good("alpha") });
    git(repo, "checkout", "-qb", "other");
    writePlugin(repo, "alpha", good("alpha", "GPL-3.0-only"));
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "relicense");

    const { results } = await checkLettlandSeed({
      listPath: writeList(["alpha"]),
      repository: repo,
    });

    assert.equal(results[0].ok, true);
  });

  void it("rejects a manifest source that points outside the repository", async () => {
    const { repo, sha } = createRepo({ alpha: good("alpha") });
    writeFileSync(
      join(repo, ".bb", "plugins.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "fixture",
        plugins: [{ name: "alpha", source: "./../outside" }],
      }),
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "escape");
    const escaped = git(repo, "rev-parse", "HEAD");

    const { results } = await checkLettlandSeed({
      listPath: writeList(["alpha"], escaped),
      repository: repo,
    });

    assert.equal(results[0].ok, false);
    assert.match(results[0].problem, /outside the repository/u);
    assert.notEqual(sha, escaped);
  });
});

void describe("command line", () => {
  void it("prints one line per plugin and exits 0 on success, 1 on failure", async () => {
    const { repo, sha } = createRepo({
      alpha: {
        name: "@fixture/bb-plugin-alpha",
        version: "1.0.0",
        license: "MIT",
      },
      beta: {
        name: "@fixture/bb-plugin-beta",
        version: "1.0.0",
        license: "GPL-3.0-only",
      },
    });

    const passing = await execFileAsync(process.execPath, [
      scriptPath,
      "--list",
      writeList(["alpha"]),
      "--repo",
      repo,
    ]);
    assert.match(passing.stdout, new RegExp(`at ${sha}`, "u"));
    assert.match(passing.stdout, /^ok {4}alpha \(MIT\)$/mu);

    const failing = await execFileAsync(process.execPath, [
      scriptPath,
      "--list",
      writeList(["alpha", "beta"]),
      "--repo",
      repo,
    ]).catch((error) => error);
    assert.equal(failing.code, 1);
    assert.match(failing.stdout, /^ok {4}alpha \(MIT\)$/mu);
    assert.match(failing.stdout, /^FAIL {2}beta: license "GPL-3\.0-only"/mu);
  });

  void it("fails loudly when the repository has no master branch", async () => {
    const { repo } = createRepo({
      alpha: {
        name: "@fixture/bb-plugin-alpha",
        version: "1.0.0",
        license: "MIT",
      },
    });

    git(repo, "branch", "-m", "master", "other");

    const failing = await execFileAsync(process.execPath, [
      scriptPath,
      "--list",
      writeList(["alpha"]),
      "--repo",
      repo,
    ]).catch((error) => error);

    assert.equal(failing.code, 1);
    assert.notEqual(failing.stderr, "");
  });
});
