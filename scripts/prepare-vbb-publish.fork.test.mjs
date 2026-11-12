import assert from "node:assert/strict";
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
import {
  NOTICE_PACKAGE_FILTERS,
  VBB_COPYRIGHT_LINE,
  buildLicenseText,
  buildPublishPackageJson,
  collectDependencyNotices,
  collectVendoredLicenses,
  formatNoticeGaps,
  generateThirdPartyNotices,
  isLicenseFileName,
  parseLicensesOutput,
  pnpmInvocation,
  prepareVbbPublish,
  reachableWorkspacePackages,
  renderThirdPartyNotices,
  summarizeNoticeGaps,
} from "./prepare-vbb-publish.fork.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = [];

after(() => {
  for (const dir of scratch) rmSync(dir, { force: true, recursive: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "vbb-publish-"));
  scratch.push(dir);
  return dir;
}

const upstreamPackageJson = {
  name: "bb-app",
  version: "0.49.0",
  bin: {
    "bb-app": "dist/bb-app.js",
    bb: "dist/bb.js",
    vbb: "dist/vbb.js",
    "bb-server": "dist/bb-server.js",
    "bb-host-daemon": "dist/bb-host-daemon.js",
  },
  files: ["app/dist", "dist", "README.md", "!**/*.map"],
  homepage: "https://github.com/get-bb/bb#readme",
  repository: { type: "git", url: "git+https://github.com/get-bb/bb.git" },
  publishConfig: { access: "restricted" },
  license: "UNLICENSED",
};

const ROOT_PACKAGE_MANIFESTS = Object.fromEntries(
  NOTICE_PACKAGE_FILTERS.map((name) => [
    name,
    { dependencies: { "an-external-package": "^1.0.0" } },
  ]),
);

function fakeWorkspace(extra = {}) {
  return async () => new Map(Object.entries({ ...ROOT_PACKAGE_MANIFESTS, ...extra }));
}

function fakeLicenses(byFilter = {}) {
  return async (_root, filters) => {
    const entries = {};
    for (const filter of filters) {
      const names = byFilter[filter] ?? [`dep-of-${filter}`];
      entries.MIT = [
        ...(entries.MIT ?? []),
        ...names.map((name) => ({ name, paths: [], versions: ["1.0.0"] })),
      ];
    }
    return entries;
  };
}

void describe("buildPublishPackageJson", () => {
  const result = buildPublishPackageJson(upstreamPackageJson);

  void it("renames the package and makes it public", () => {
    assert.equal(result.name, "@valksor/vbb");
    assert.deepEqual(result.publishConfig, { access: "public" });
    assert.equal(result.license, "MIT");
  });

  void it("publishes exactly the vbb, vbb-server, and vbb-host-daemon bins", () => {
    assert.deepEqual(result.bin, {
      vbb: "dist/vbb.js",
      "vbb-server": "dist/bb-server.js",
      "vbb-host-daemon": "dist/bb-host-daemon.js",
    });
    for (const forbidden of ["bb", "bb-app", "vbb-app"]) {
      assert.equal(forbidden in result.bin, false, forbidden);
    }
  });

  void it("adds the license files and points the metadata at valksor/vbb", () => {
    assert.ok(result.files.includes("LICENSE"));
    assert.ok(result.files.includes("THIRD_PARTY_NOTICES"));
    assert.equal(result.files.at(-1), "!**/*.map");
    assert.equal(result.homepage, "https://github.com/valksor/vbb#readme");
    assert.equal(result.bugs.url, "https://github.com/valksor/vbb/issues");
    assert.equal(
      result.repository.url,
      "git+https://github.com/valksor/vbb.git",
    );
  });

  void it("does not change the input and is idempotent", () => {
    assert.equal(upstreamPackageJson.name, "bb-app");
    assert.deepEqual(buildPublishPackageJson(result), result);
  });
});

void describe("buildLicenseText", () => {
  void it("keeps the root license verbatim and appends the vbb copyright line", () => {
    const root = readFileSync(join(repoRoot, "LICENSE"), "utf8");
    const text = buildLicenseText(root);
    assert.ok(text.startsWith(root.trimEnd()));
    assert.ok(text.endsWith(`\n\n${VBB_COPYRIGHT_LINE}\n`));
  });
});

void describe("renderThirdPartyNotices", () => {
  void it("prints each package with its license text and flags a missing text", () => {
    const text = renderThirdPartyNotices({
      dependencies: [
        {
          homepage: "https://x",
          key: "a@1.0.0",
          license: "MIT",
          text: "MIT text A",
        },
        { homepage: null, key: "b@2.0.0", license: "ISC", text: null },
      ],
      vendored: [{ path: "plugins/p/X-LICENSE", text: "vendored text" }],
    });
    assert.match(
      text,
      /a@1\.0\.0\nLicense: MIT\nHomepage: https:\/\/x\n\nMIT text A/u,
    );
    assert.match(
      text,
      /b@2\.0\.0\nLicense: ISC\n\nNo license file was found in b@2\.0\.0\./u,
    );
    assert.match(
      text,
      /Vendored file: plugins\/p\/X-LICENSE\n\nvendored text/u,
    );
  });
});

void describe("notice gaps and header", () => {
  void it("says the list may include packages that do not ship", () => {
    const text = renderThirdPartyNotices({ dependencies: [], vendored: [] });
    assert.match(text, /can include packages that do not ship in the published files/u);
    assert.doesNotMatch(text, /bundles code from/u);
  });

  void it("formats both gap lists with counts, and prints counts of zero without failing", () => {
    assert.equal(
      formatNoticeGaps({
        missingText: ["a@1.0.0", "b@2.0.0"],
        unknownLicense: ["b@2.0.0"],
      }),
      "Packages with no license file found: 2\n  a@1.0.0\n  b@2.0.0\nPackages with an Unknown license: 1\n  b@2.0.0\n",
    );
    assert.equal(
      formatNoticeGaps({ missingText: [], unknownLicense: [] }),
      "Packages with no license file found: 0\nPackages with an Unknown license: 0\n",
    );
  });

  void it("is printed by the publish, desktop and host builds", () => {
    for (const file of [
      "scripts/prepare-vbb-publish.fork.mjs",
      "apps/desktop/scripts/build.mjs",
      "packages/bb-app/scripts/build-host.mjs",
    ]) {
      assert.match(
        readFileSync(join(repoRoot, file), "utf8"),
        /process\.stdout\.write\(\s*formatNoticeGaps\(/u,
        file,
      );
    }
  });
});

void describe("prepareVbbPublish", () => {
  void it("rewrites package.json and adds LICENSE, THIRD_PARTY_NOTICES, and README.md", async () => {
    const packageDir = tempDir();
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify(upstreamPackageJson),
    );
    writeFileSync(join(packageDir, "README.md"), "upstream readme");
    writeFileSync(join(packageDir, "README.fork.md"), "vbb readme");

    await prepareVbbPublish({
      listLicenses: fakeLicenses(),
      listWorkspacePackages: fakeWorkspace(),
      packageDir,
      repoRoot,
    });

    const written = JSON.parse(
      readFileSync(join(packageDir, "package.json"), "utf8"),
    );
    assert.equal(written.name, "@valksor/vbb");
    assert.equal(
      readFileSync(join(packageDir, "README.md"), "utf8"),
      "vbb readme",
    );
    assert.ok(
      readFileSync(join(packageDir, "LICENSE"), "utf8").includes(
        "Copyright (c) 2026 Michael Yong",
      ),
    );
    assert.ok(
      readFileSync(join(packageDir, "LICENSE"), "utf8").endsWith(
        `${VBB_COPYRIGHT_LINE}\n`,
      ),
    );
    assert.match(
      readFileSync(join(packageDir, "THIRD_PARTY_NOTICES"), "utf8"),
      /^THIRD-PARTY NOTICES/u,
    );
  });
});

void describe("workspace links", () => {
  void it("follows dependencies, devDependencies, and optionalDependencies through workspace packages only", () => {
    const packages = new Map([
      ["root", { dependencies: { mid: "workspace:*", lodash: "^4" } }],
      ["mid", { devDependencies: { leaf: "workspace:*" } }],
      ["leaf", { optionalDependencies: { deep: "workspace:*" } }],
      ["deep", {}],
      ["unrelated", {}],
    ]);

    assert.deepEqual(
      reachableWorkspacePackages({ packages, roots: ["root"] }),
      ["deep", "leaf", "mid", "root"],
    );
  });

  void it("terminates on a cycle and rejects a root that is not in the workspace", () => {
    const packages = new Map([
      ["a", { dependencies: { b: "workspace:*" } }],
      ["b", { dependencies: { a: "workspace:*" } }],
    ]);
    assert.deepEqual(reachableWorkspacePackages({ packages, roots: ["a"] }), [
      "a",
      "b",
    ]);
    assert.throws(
      () => reachableWorkspacePackages({ packages, roots: ["missing"] }),
      /workspace package missing was not found/u,
    );
  });

  void it("asks for the notices of every package reachable through a workspace link", async () => {
    const asked = [];
    const dependencies = await collectDependencyNotices({
      listLicenses: async (_root, filters) => {
        asked.push(filters);
        return {
          MIT: filters.map((filter) => ({
            name: `dep-of-${filter}`,
            paths: [],
            versions: ["1.0.0"],
          })),
        };
      },
      listWorkspacePackages: fakeWorkspace({
        "@bb/bundled-plugins": { dependencies: { "bb-plugin-x": "workspace:*" } },
        "bb-plugin-x": { dependencies: { "bb-plugin-y": "workspace:*" } },
        "bb-plugin-y": {},
        "bb-unrelated": {},
      }),
      repoRoot,
    });

    const batch = asked.at(-1);
    assert.deepEqual(batch, ["bb-plugin-x", "bb-plugin-y"]);
    assert.ok(!asked.flat().includes("bb-unrelated"));
    assert.ok(dependencies.some((entry) => entry.key === "dep-of-bb-plugin-y@1.0.0"));
  });
});

void describe("loud failures", () => {
  void it("throws when a package with external dependencies returns no entries", async () => {
    await assert.rejects(
      collectDependencyNotices({
        listLicenses: async () => ({}),
        listWorkspacePackages: fakeWorkspace(),
        repoRoot,
      }),
      /pnpm licenses list returned no packages for bb-app; refusing to write incomplete third-party notices/u,
    );
  });

  void it("accepts an empty result for a root that only links workspace packages", async () => {
    const dependencies = await collectDependencyNotices({
      listLicenses: fakeLicenses(),
      listWorkspacePackages: fakeWorkspace({
        "@bb/bundled-plugins": { dependencies: { "bb-plugin-x": "workspace:*" } },
        "bb-plugin-x": { dependencies: { "an-external-package": "^1.0.0" } },
      }),
      repoRoot,
    });
    assert.ok(dependencies.length > 0);

    const asked = [];
    await collectDependencyNotices({
      listLicenses: async (root, filters) => {
        asked.push(filters);
        return filters[0] === "@bb/bundled-plugins"
          ? {}
          : fakeLicenses()(root, filters);
      },
      listWorkspacePackages: fakeWorkspace({
        "@bb/bundled-plugins": { dependencies: { "bb-plugin-x": "workspace:*" } },
        "bb-plugin-x": { dependencies: { "an-external-package": "^1.0.0" } },
      }),
      repoRoot,
    });
    assert.ok(asked.some((filters) => filters[0] === "@bb/bundled-plugins"));
  });

  void it("throws when every listing is empty, even if each root has no external dependency of its own", async () => {
    await assert.rejects(
      collectDependencyNotices({
        listLicenses: async () => ({}),
        listWorkspacePackages: async () =>
          new Map(NOTICE_PACKAGE_FILTERS.map((name) => [name, {}])),
        repoRoot,
      }),
      /returned no packages for any workspace package/u,
    );
  });

  void it("throws when only the workspace-linked batch comes back empty", async () => {
    await assert.rejects(
      collectDependencyNotices({
        listLicenses: async (root, filters) =>
          filters.length === 1 && NOTICE_PACKAGE_FILTERS.includes(filters[0])
            ? fakeLicenses()(root, filters)
            : {},
        listWorkspacePackages: fakeWorkspace({
          "bb-plugin-x": { dependencies: { "an-external-package": "^1.0.0" } },
          "@bb/server": { dependencies: { "bb-plugin-x": "workspace:*" } },
        }),
        repoRoot,
      }),
      /returned no packages for bb-plugin-x/u,
    );
  });

  void it("writes no file when the listing is empty", async () => {
    const packageDir = tempDir();
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify(upstreamPackageJson),
    );

    await assert.rejects(
      prepareVbbPublish({
        listLicenses: async () => ({}),
        listWorkspacePackages: fakeWorkspace(),
        packageDir,
        repoRoot,
      }),
      /returned no packages/u,
    );

    assert.equal(
      JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).name,
      "bb-app",
    );
    assert.throws(() => readFileSync(join(packageDir, "THIRD_PARTY_NOTICES")));
  });

  void it("throws on pnpm output that is not JSON, and reads pnpm's one documented empty message", () => {
    assert.deepEqual(parseLicensesOutput('{"MIT":[]}\n', "x"), { MIT: [] });
    assert.deepEqual(
      parseLicensesOutput("No licenses in packages found\n", "x"),
      {},
    );
    assert.throws(
      () => parseLicensesOutput("ERR_PNPM_SOMETHING changed", "bb-app, @bb/cli"),
      /pnpm licenses list did not print JSON for bb-app, @bb\/cli: ERR_PNPM_SOMETHING changed/u,
    );
    assert.throws(() => parseLicensesOutput("", "x"), /did not print JSON/u);
  });
});

void describe("pnpm invocation", () => {
  const args = ["licenses", "list", "--json", "--filter", "@bb/server"];

  void it("runs the pnpm.cmd shim through the shell on win32 with only fixed, shell-safe arguments", () => {
    assert.deepEqual(pnpmInvocation("win32", args), {
      args,
      command: "pnpm.cmd",
      options: { shell: true },
    });
    assert.deepEqual(
      pnpmInvocation("win32", ["ls", "-r", "--json", "--depth", "-1"]).command,
      "pnpm.cmd",
    );
  });

  void it("refuses an argument a Windows shell would interpret", () => {
    for (const unsafe of ["a&b", "a b", "a|b", "$(x)", 'a"b', "a;b", "a%b%"]) {
      assert.throws(
        () => pnpmInvocation("win32", ["--filter", unsafe]),
        /refusing to pass/u,
        unsafe,
      );
    }
  });

  void it("runs pnpm directly with no shell on other platforms", () => {
    for (const platform of ["linux", "darwin"]) {
      assert.deepEqual(pnpmInvocation(platform, args), {
        args,
        command: "pnpm",
        options: {},
      });
    }
    assert.equal(pnpmInvocation("linux", ["--filter", "a&b"]).options.shell, undefined);
  });
});

void describe("license file names", () => {
  void it("accepts license documents and rejects source files that merely mention notices", () => {
    for (const name of [
      "LICENSE",
      "LICENSE.md",
      "LICENCE.txt",
      "license-MIT",
      "NOTICE",
      "COPYING",
      "DEVBROWSER-LICENSE",
      "LICENSE.APACHE2",
    ]) {
      assert.equal(isLicenseFileName(name), true, name);
    }
    for (const name of [
      "queued-system-notice.ts",
      "queued-system-notice.test.ts",
      "system-notice-dispatch.test.ts",
      "notice.js",
      "license.json",
      "NoticeBanner.tsx",
      "license.css",
      "package.json",
      "readme.md",
    ]) {
      assert.equal(isLicenseFileName(name), false, name);
    }
  });

  void it("lists the packages that have no license text or an Unknown license", () => {
    assert.deepEqual(
      summarizeNoticeGaps([
        { key: "a@1.0.0", license: "MIT", text: "text" },
        { key: "b@1.0.0", license: "MIT", text: null },
        { key: "c@1.0.0", license: "Unknown", text: "text" },
        { key: "d@1.0.0", license: "Unknown", text: null },
      ]),
      {
        missingText: ["b@1.0.0", "d@1.0.0"],
        unknownLicense: ["c@1.0.0", "d@1.0.0"],
      },
    );
  });
});

void describe("the real notices for this repository", () => {
  void it("name a dependency reached only through a workspace package", async () => {
    const { gaps, text } = await generateThirdPartyNotices({ repoRoot });

    assert.match(text, /^remark-parse@/mu);
    assert.match(text, /^hono@/mu);
    assert.match(text, /^quickjs-emscripten-core@/mu);
    assert.match(
      text,
      /Vendored file: plugins\/browser-automation\/DEVBROWSER-LICENSE/u,
    );
    assert.ok(Array.isArray(gaps.missingText));
    assert.ok(Array.isArray(gaps.unknownLicense));
    assert.doesNotMatch(text, /Vendored file: .*queued-system-notice/u);
    assert.doesNotMatch(text, /Vendored file: .*\.test\.ts/u);
    for (const manifest of ["packages/bb-app", "apps/server"]) {
      const direct = JSON.parse(
        readFileSync(join(repoRoot, manifest, "package.json"), "utf8"),
      );
      assert.equal(
        Object.keys({ ...direct.dependencies, ...direct.devDependencies }).includes(
          "quickjs-emscripten-core",
        ),
        false,
        `${manifest} must not declare quickjs-emscripten-core itself`,
      );
    }
  });

  void it("finds the vendored license files outside node_modules", () => {
    const paths = collectVendoredLicenses(repoRoot).map((entry) => entry.path);
    assert.ok(paths.includes("plugins/browser-automation/DEVBROWSER-LICENSE"));
    assert.ok(paths.every((path) => !path.includes("node_modules")));
    assert.ok(!paths.includes("LICENSE"));
  });
});
