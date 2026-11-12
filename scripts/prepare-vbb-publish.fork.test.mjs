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
  collectVendoredLicenses,
  generateThirdPartyNotices,
  prepareVbbPublish,
  renderThirdPartyNotices,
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

describe("buildPublishPackageJson", () => {
  const result = buildPublishPackageJson(upstreamPackageJson);

  it("renames the package and makes it public", () => {
    assert.equal(result.name, "@valksor/vbb");
    assert.deepEqual(result.publishConfig, { access: "public" });
    assert.equal(result.license, "MIT");
  });

  it("publishes exactly the vbb, vbb-server, and vbb-host-daemon bins", () => {
    assert.deepEqual(result.bin, {
      vbb: "dist/vbb.js",
      "vbb-server": "dist/bb-server.js",
      "vbb-host-daemon": "dist/bb-host-daemon.js",
    });
    for (const forbidden of ["bb", "bb-app", "vbb-app"]) {
      assert.equal(forbidden in result.bin, false, forbidden);
    }
  });

  it("adds the license files and points the metadata at valksor/vbb", () => {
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

  it("does not change the input and is idempotent", () => {
    assert.equal(upstreamPackageJson.name, "bb-app");
    assert.deepEqual(buildPublishPackageJson(result), result);
  });
});

describe("buildLicenseText", () => {
  it("keeps the root license verbatim and appends the vbb copyright line", () => {
    const root = readFileSync(join(repoRoot, "LICENSE"), "utf8");
    const text = buildLicenseText(root);
    assert.ok(text.startsWith(root.trimEnd()));
    assert.ok(text.endsWith(`\n\n${VBB_COPYRIGHT_LINE}\n`));
  });
});

describe("renderThirdPartyNotices", () => {
  it("prints each package with its license text and flags a missing text", () => {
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

describe("prepareVbbPublish", () => {
  it("rewrites package.json and adds LICENSE, THIRD_PARTY_NOTICES, and README.md", async () => {
    const packageDir = tempDir();
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify(upstreamPackageJson),
    );
    writeFileSync(join(packageDir, "README.md"), "upstream readme");
    writeFileSync(join(packageDir, "README.fork.md"), "vbb readme");

    await prepareVbbPublish({
      listLicenses: async () => ({}),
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

describe("the real notices for this repository", () => {
  it("cover bundled dependencies, devDependencies, vendored licenses, and transitive workspace dependencies", async () => {
    const notices = await generateThirdPartyNotices({ repoRoot });

    assert.match(notices, /^remark-parse@/mu);
    assert.match(notices, /^hono@/mu);
    assert.match(
      notices,
      /Vendored file: plugins\/browser-automation\/DEVBROWSER-LICENSE/u,
    );

    const directlyDeclared = new Set();
    const manifests = [
      "packages/bb-app",
      "apps/server",
      "apps/host-daemon",
      "apps/app",
      "apps/cli",
      "packages/bundled-plugins",
    ];
    for (const directory of manifests) {
      const manifest = JSON.parse(
        readFileSync(join(repoRoot, directory, "package.json"), "utf8"),
      );
      for (const field of ["dependencies", "devDependencies"]) {
        for (const name of Object.keys(manifest[field] ?? {})) {
          directlyDeclared.add(name);
        }
      }
    }
    const listed = [
      ...notices.matchAll(/^((?:@[^/\n]+\/)?[^@\n]+)@[^\n]+$/gmu),
    ].map((match) => match[1]);
    const transitive = listed.filter(
      (name) => !directlyDeclared.has(name) && !name.startsWith("@bb/"),
    );
    assert.ok(
      transitive.length > 0,
      "a dependency reached only through a @bb/* workspace package appears",
    );
    assert.equal(NOTICE_PACKAGE_FILTERS.length, 6);
  });

  it("finds the vendored license files outside node_modules", () => {
    const paths = collectVendoredLicenses(repoRoot).map((entry) => entry.path);
    assert.ok(paths.includes("plugins/browser-automation/DEVBROWSER-LICENSE"));
    assert.ok(paths.every((path) => !path.includes("node_modules")));
    assert.ok(!paths.includes("LICENSE"));
  });
});
