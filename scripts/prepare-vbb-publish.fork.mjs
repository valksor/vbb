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
import {
  basename,
  dirname,
  extname,
  join,
  relative,
  resolve,
} from "node:path";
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
const LICENSE_NAME_PATTERN =
  /^(?:.*[-_.])?(?:licen[sc]e|notice|copying)(?:[-_.].*)?$/iu;
const CODE_FILE_EXTENSIONS = new Set([
  ".cjs",
  ".css",
  ".cts",
  ".html",
  ".js",
  ".json",
  ".jsx",
  ".map",
  ".mjs",
  ".mts",
  ".py",
  ".sh",
  ".snap",
  ".svelte",
  ".ts",
  ".tsx",
  ".vue",
  ".yaml",
  ".yml",
]);
const WORKSPACE_DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
];

export function isLicenseFileName(name) {
  return (
    LICENSE_NAME_PATTERN.test(name) &&
    !CODE_FILE_EXTENSIONS.has(extname(name).toLowerCase())
  );
}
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
    .filter(isLicenseFileName)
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

const WINDOWS_SAFE_ARGUMENT = /^[A-Za-z0-9@/._=-]+$/u;

export function pnpmInvocation(platform, args) {
  if (platform !== "win32") {
    return { args, command: "pnpm", options: {} };
  }
  for (const argument of args) {
    if (!WINDOWS_SAFE_ARGUMENT.test(argument)) {
      throw new Error(
        `refusing to pass ${JSON.stringify(argument)} to pnpm.cmd through a shell`,
      );
    }
  }
  return { args, command: "pnpm.cmd", options: { shell: true } };
}

function runPnpm(repoRoot, args, maxBuffer) {
  const invocation = pnpmInvocation(process.platform, args);
  return execFileAsync(invocation.command, invocation.args, {
    ...invocation.options,
    cwd: repoRoot,
    maxBuffer,
  });
}

async function defaultListLicenses(repoRoot, filters) {
  const { stdout } = await runPnpm(
    repoRoot,
    [
      "licenses",
      "list",
      "--json",
      ...filters.flatMap((filter) => ["--filter", filter]),
    ],
    256 * 1024 * 1024,
  );
  return parseLicensesOutput(stdout, filters.join(", "));
}

const NO_LICENSES_MESSAGE = "No licenses in packages found";

export function parseLicensesOutput(stdout, label) {
  const trimmed = stdout.trim();
  if (trimmed === NO_LICENSES_MESSAGE) return {};
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      `pnpm licenses list did not print JSON for ${label}: ${trimmed.slice(0, 200)}`,
      { cause: error },
    );
  }
}

async function defaultListWorkspacePackages(repoRoot) {
  const { stdout } = await runPnpm(
    repoRoot,
    ["ls", "-r", "--json", "--depth", "-1"],
    64 * 1024 * 1024,
  );
  let listed;
  try {
    listed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      `pnpm ls -r did not print JSON: ${stdout.trim().slice(0, 200)}`,
      { cause: error },
    );
  }
  const packages = new Map();
  for (const entry of listed) {
    if (typeof entry.name !== "string") continue;
    packages.set(
      entry.name,
      JSON.parse(readFileSync(join(entry.path, "package.json"), "utf8")),
    );
  }
  return packages;
}

export function reachableWorkspacePackages({ packages, roots }) {
  const reached = new Set();
  const pending = [...roots];
  while (pending.length > 0) {
    const name = pending.pop();
    if (reached.has(name)) continue;
    const manifest = packages.get(name);
    if (manifest === undefined) {
      throw new Error(`workspace package ${name} was not found`);
    }
    reached.add(name);
    for (const field of WORKSPACE_DEPENDENCY_FIELDS) {
      for (const dependency of Object.keys(manifest[field] ?? {})) {
        if (packages.has(dependency)) pending.push(dependency);
      }
    }
  }
  return [...reached].sort();
}

function countEntries(licensesByName) {
  return Object.values(licensesByName).reduce(
    (total, entries) => total + entries.length,
    0,
  );
}

export function summarizeNoticeGaps(dependencies) {
  return {
    missingText: dependencies
      .filter((entry) => entry.text === null)
      .map((entry) => entry.key),
    unknownLicense: dependencies
      .filter((entry) => /^unknown$/iu.test(entry.license))
      .map((entry) => entry.key),
  };
}

function declaresExternalDependency(manifest, packages) {
  return WORKSPACE_DEPENDENCY_FIELDS.some((field) =>
    Object.keys(manifest[field] ?? {}).some((name) => !packages.has(name)),
  );
}

export function formatNoticeGaps(gaps) {
  return [
    ["with no license file found", gaps.missingText],
    ["with an Unknown license", gaps.unknownLicense],
  ]
    .map(
      ([label, keys]) =>
        `Packages ${label}: ${keys.length}\n${keys.map((key) => `  ${key}\n`).join("")}`,
    )
    .join("");
}

export async function collectDependencyNotices({
  listLicenses = defaultListLicenses,
  listWorkspacePackages = defaultListWorkspacePackages,
  repoRoot,
}) {
  const packages = await listWorkspacePackages(repoRoot);
  const reached = reachableWorkspacePackages({
    packages,
    roots: NOTICE_PACKAGE_FILTERS,
  });
  const linked = reached.filter((name) => !NOTICE_PACKAGE_FILTERS.includes(name));
  const batches = [
    ...NOTICE_PACKAGE_FILTERS.map((filter) => ({
      expectEntries: declaresExternalDependency(packages.get(filter), packages),
      filters: [filter],
    })),
    { expectEntries: linked.length > 0, filters: linked },
  ].filter((batch) => batch.filters.length > 0);
  const byKey = new Map();
  for (const { expectEntries, filters } of batches) {
    const licensesByName = await listLicenses(repoRoot, filters);
    if (expectEntries && countEntries(licensesByName) === 0) {
      throw new Error(
        `pnpm licenses list returned no packages for ${filters.length === 1 ? filters[0] : filters.join(", ")}; refusing to write incomplete third-party notices`,
      );
    }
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
  if (byKey.size === 0) {
    throw new Error(
      "pnpm licenses list returned no packages for any workspace package; refusing to write incomplete third-party notices",
    );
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
    } else if (entry.isFile() && isLicenseFileName(entry.name)) {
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
    "The packages and files listed below are dependencies of this package or its build.",
    "The list can include packages that do not ship in the published files.",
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

export async function generateThirdPartyNotices({
  listLicenses,
  listWorkspacePackages,
  repoRoot,
}) {
  const dependencies = await collectDependencyNotices({
    ...(listLicenses === undefined ? {} : { listLicenses }),
    ...(listWorkspacePackages === undefined ? {} : { listWorkspacePackages }),
    repoRoot,
  });
  return {
    gaps: summarizeNoticeGaps(dependencies),
    text: renderThirdPartyNotices({
      dependencies,
      vendored: collectVendoredLicenses(repoRoot),
    }),
  };
}

export async function writeLicenseFiles({
  listLicenses,
  listWorkspacePackages,
  repoRoot,
  targetDir,
}) {
  const notices = await generateThirdPartyNotices({
    ...(listLicenses === undefined ? {} : { listLicenses }),
    ...(listWorkspacePackages === undefined ? {} : { listWorkspacePackages }),
    repoRoot,
  });
  writeFileSync(
    join(targetDir, "LICENSE"),
    buildLicenseText(readFileSync(join(repoRoot, "LICENSE"), "utf8")),
  );
  writeFileSync(join(targetDir, "THIRD_PARTY_NOTICES"), notices.text);
  return notices.gaps;
}

export async function prepareVbbPublish({
  listLicenses,
  listWorkspacePackages,
  packageDir,
  repoRoot,
}) {
  const packageJsonPath = join(packageDir, "package.json");
  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  const gaps = await writeLicenseFiles({
    ...(listLicenses === undefined ? {} : { listLicenses }),
    ...(listWorkspacePackages === undefined ? {} : { listWorkspacePackages }),
    repoRoot,
    targetDir: packageDir,
  });
  writeFileSync(
    packageJsonPath,
    `${JSON.stringify(buildPublishPackageJson(packageJson), null, 2)}\n`,
  );
  const readme = join(packageDir, "README.fork.md");
  if (existsSync(readme)) {
    copyFileSync(readme, join(packageDir, "README.md"));
  }
  return gaps;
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
  const gaps = await prepareVbbPublish({ packageDir, repoRoot });
  process.stdout.write(
    `Prepared ${basename(packageDir)} for publishing as ${VBB_NPM_PACKAGE}\n`,
  );
  process.stdout.write(formatNoticeGaps(gaps));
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
