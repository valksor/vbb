import { execFile } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const VBB_NPM_PACKAGE = "@valksor/vbb";
export const NOTICE_PACKAGE_FILTERS = [
  "bb-app",
  "@bb/server",
  "@bb/host-daemon",
  "@bb/app",
  "@bb/cli",
  "@bb/bundled-plugins",
];
export const VBB_COPYRIGHT_LINE = "Copyright (c) 2026 vbb contributors";
const LICENSE_FILE_PATTERN =
  /^(?:.*[-_.])?(?:licen[sc]e|notice|copying)(?:[-_.].*)?$/iu;
const VENDORED_SCAN_ROOTS = [
  "packages",
  "plugins",
  "apps/server",
  "apps/host-daemon",
  "apps/app",
  "apps/cli",
];
const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  ".turbo",
  ".git",
  "release",
]);

export function buildPublishPackageJson(packageJson) {
  const existing = packageJson.files ?? [];
  const included = existing.filter((entry) => !entry.startsWith("!"));
  const excluded = existing.filter((entry) => entry.startsWith("!"));
  const files = [
    ...new Set([...included, "LICENSE", "THIRD_PARTY_NOTICES", ...excluded]),
  ];
  return {
    ...packageJson,
    name: VBB_NPM_PACKAGE,
    homepage: "https://github.com/valksor/vbb#readme",
    bugs: { url: "https://github.com/valksor/vbb/issues" },
    repository: {
      type: "git",
      url: "git+https://github.com/valksor/vbb.git",
      directory: "packages/bb-app",
    },
    license: "MIT",
    publishConfig: { access: "public" },
    bin: {
      vbb: "dist/vbb.js",
      "vbb-server": "dist/bb-server.js",
      "vbb-host-daemon": "dist/bb-host-daemon.js",
    },
    files,
  };
}

export function buildLicenseText(rootLicense) {
  return `${rootLicense.trimEnd()}\n\n${VBB_COPYRIGHT_LINE}\n`;
}

function findLicenseFiles(directory) {
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  return names
    .filter((name) => LICENSE_FILE_PATTERN.test(name))
    .map((name) => join(directory, name))
    .filter((path) => {
      try {
        return statSync(path).isFile();
      } catch {
        return false;
      }
    })
    .sort();
}

function readLicenseText(packageDirectory) {
  const files = findLicenseFiles(packageDirectory);
  if (files.length === 0) {
    return null;
  }
  return files.map((path) => readFileSync(path, "utf8").trimEnd()).join("\n\n");
}

async function defaultListLicenses(repoRoot, filter) {
  const { stdout } = await execFileAsync(
    "pnpm",
    ["licenses", "list", "--json", "--filter", filter],
    { cwd: repoRoot, maxBuffer: 256 * 1024 * 1024 },
  );
  const trimmed = stdout.trim();
  return trimmed.startsWith("{") ? JSON.parse(trimmed) : {};
}

export async function collectDependencyNotices({
  listLicenses = defaultListLicenses,
  repoRoot,
}) {
  const byKey = new Map();
  for (const filter of NOTICE_PACKAGE_FILTERS) {
    const licensesByName = await listLicenses(repoRoot, filter);
    for (const [license, entries] of Object.entries(licensesByName)) {
      for (const entry of entries) {
        entry.versions.forEach((version, index) => {
          const key = `${entry.name}@${version}`;
          if (byKey.has(key)) {
            return;
          }
          const path = entry.paths[index] ?? entry.paths[0] ?? null;
          byKey.set(key, {
            homepage: entry.homepage ?? null,
            key,
            license: entry.license ?? license,
            text: path === null ? null : readLicenseText(path),
          });
        });
      }
    }
  }
  return [...byKey.values()].sort((left, right) =>
    left.key.localeCompare(right.key),
  );
}

function walkVendoredLicenses(directory, found) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name) && !entry.name.startsWith(".")) {
        walkVendoredLicenses(join(directory, entry.name), found);
      }
    } else if (entry.isFile() && LICENSE_FILE_PATTERN.test(entry.name)) {
      found.push(join(directory, entry.name));
    }
  }
}

export function collectVendoredLicenses(repoRoot) {
  const rootLicense = realpathSync(join(repoRoot, "LICENSE"));
  const found = [];
  for (const root of VENDORED_SCAN_ROOTS) {
    walkVendoredLicenses(join(repoRoot, root), found);
  }
  return found
    .filter((path) => realpathSync(path) !== rootLicense)
    .sort()
    .map((path) => ({
      path: relative(repoRoot, path),
      text: readFileSync(path, "utf8").trimEnd(),
    }));
}

const SEPARATOR = "=".repeat(80);

export function renderThirdPartyNotices({ dependencies, vendored }) {
  const lines = [
    "THIRD-PARTY NOTICES",
    "",
    "This package bundles code from the packages and files listed below.",
    "Each entry carries the license text published with that package.",
    "",
  ];
  for (const entry of dependencies) {
    lines.push(SEPARATOR, entry.key, `License: ${entry.license}`);
    if (entry.homepage !== null) {
      lines.push(`Homepage: ${entry.homepage}`);
    }
    lines.push(
      "",
      entry.text ?? `No license file was found in ${entry.key}.`,
      "",
    );
  }
  for (const entry of vendored) {
    lines.push(SEPARATOR, `Vendored file: ${entry.path}`, "", entry.text, "");
  }
  return `${lines.join("\n")}\n`;
}

export async function generateThirdPartyNotices({ listLicenses, repoRoot }) {
  const dependencies = await collectDependencyNotices({
    ...(listLicenses === undefined ? {} : { listLicenses }),
    repoRoot,
  });
  return renderThirdPartyNotices({
    dependencies,
    vendored: collectVendoredLicenses(repoRoot),
  });
}

export async function prepareVbbPublish({
  listLicenses,
  packageDir,
  repoRoot,
}) {
  const packageJsonPath = join(packageDir, "package.json");
  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  writeFileSync(
    packageJsonPath,
    `${JSON.stringify(buildPublishPackageJson(packageJson), null, 2)}\n`,
  );
  writeFileSync(
    join(packageDir, "LICENSE"),
    buildLicenseText(readFileSync(join(repoRoot, "LICENSE"), "utf8")),
  );
  writeFileSync(
    join(packageDir, "THIRD_PARTY_NOTICES"),
    await generateThirdPartyNotices({
      ...(listLicenses === undefined ? {} : { listLicenses }),
      repoRoot,
    }),
  );
  const readme = join(packageDir, "README.fork.md");
  if (existsSync(readme)) {
    copyFileSync(readme, join(packageDir, "README.md"));
  }
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--package-dir" || flag === "--repo-root") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error(`${flag} requires a path`);
      }
      options[flag === "--package-dir" ? "packageDir" : "repoRoot"] =
        resolve(value);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  return options;
}

async function main() {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const options = parseArguments(process.argv.slice(2));
  const repoRoot = options.repoRoot ?? resolve(scriptDir, "..");
  const packageDir = options.packageDir ?? join(repoRoot, "packages", "bb-app");
  await prepareVbbPublish({ packageDir, repoRoot });
  process.stdout.write(
    `Prepared ${basename(packageDir)} for publishing as ${VBB_NPM_PACKAGE}\n`,
  );
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
