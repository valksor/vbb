import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const LETTLAND_REPOSITORY_URL =
  "https://github.com/lettland/bb-plugins.git";
export const LETTLAND_SEED_LIST_RELATIVE_PATH =
  "plugins/lettland-seed.fork.json";
export const MIT_COMPATIBLE_LICENSES = new Set([
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BlueOak-1.0.0",
  "CC0-1.0",
  "ISC",
  "MIT",
  "Unlicense",
  "Zlib",
]);

const PLUGIN_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;
const COLLECTION_MANIFEST_PATH = ".bb/plugins.json";
const LOCKFILE_NAME = "package-lock.json";

export function deriveManifestId(packageName) {
  const base = packageName.includes("/")
    ? (packageName.split("/").at(-1) ?? packageName)
    : packageName;
  return base
    .replace(/^bb-plugin-/u, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function tokenizeLicenseExpression(expression) {
  const tokens = expression.match(/\(|\)|[^\s()]+/gu);
  return tokens ?? [];
}

export function isMitCompatibleLicense(expression) {
  if (typeof expression !== "string") return false;
  const tokens = tokenizeLicenseExpression(expression);
  let position = 0;
  const malformed = Symbol("malformed");

  function parseTerm() {
    const token = tokens[position];
    if (
      token === undefined ||
      token === ")" ||
      token === "AND" ||
      token === "OR" ||
      token === "WITH"
    ) {
      throw malformed;
    }
    position += 1;
    if (token === "(") {
      const value = parseOr();
      if (tokens[position] !== ")") throw malformed;
      position += 1;
      return value;
    }
    if (tokens[position] === "WITH") {
      position += 1;
      if (tokens[position] === undefined) throw malformed;
      position += 1;
    }
    return MIT_COMPATIBLE_LICENSES.has(token);
  }

  function parseAnd() {
    let value = parseTerm();
    while (tokens[position] === "AND") {
      position += 1;
      const next = parseTerm();
      value = value && next;
    }
    return value;
  }

  function parseOr() {
    let value = parseAnd();
    while (tokens[position] === "OR") {
      position += 1;
      const next = parseAnd();
      value = value || next;
    }
    return value;
  }

  try {
    const value = parseOr();
    return position === tokens.length && value;
  } catch (error) {
    if (error === malformed) return false;
    throw error;
  }
}

export function parseSeedList(raw) {
  const parsed = JSON.parse(raw);
  const problems = [];
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("the seed list must be a JSON object");
  }
  if (parsed.schemaVersion !== 1) problems.push("schemaVersion must be 1");
  if (parsed.ref !== "master") {
    problems.push('ref must be "master"');
  }
  if (
    Object.keys(parsed).some(
      (key) => !["plugins", "schemaVersion", "ref"].includes(key),
    )
  ) {
    problems.push("the seed list contains unknown keys");
  }
  if (
    !Array.isArray(parsed.plugins) ||
    parsed.plugins.length === 0 ||
    parsed.plugins.some(
      (name) => typeof name !== "string" || !PLUGIN_NAME_PATTERN.test(name),
    )
  ) {
    problems.push("plugins must be a non-empty array of plugin names");
  } else if (new Set(parsed.plugins).size !== parsed.plugins.length) {
    problems.push("plugin names must be unique");
  }
  if (problems.length > 0) {
    throw new Error(`invalid seed list: ${problems.join("; ")}`);
  }
  return { plugins: parsed.plugins, ref: parsed.ref };
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(
      `${label} is missing or not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function pluginDirectory(checkout, entry) {
  if (typeof entry.source !== "string" || !entry.source.startsWith("./")) {
    throw new Error(`source "${String(entry.source)}" must start with "./"`);
  }
  const directory = resolve(checkout, entry.source);
  const outside = relative(checkout, directory);
  if (outside.startsWith("..") || isAbsolute(outside)) {
    throw new Error(`source "${entry.source}" points outside the repository`);
  }
  return directory;
}

export function checkCheckout(checkout, list) {
  const manifest = readJson(
    join(checkout, COLLECTION_MANIFEST_PATH),
    COLLECTION_MANIFEST_PATH,
  );
  const entries = Array.isArray(manifest.plugins) ? manifest.plugins : [];
  return list.plugins.map((name) => {
    const entry = entries.find((candidate) => candidate.name === name);
    if (entry === undefined) {
      return {
        name,
        ok: false,
        problem: `not listed in ${COLLECTION_MANIFEST_PATH} at ${list.ref}`,
      };
    }
    try {
      const directory = pluginDirectory(checkout, entry);
      const pkg = readJson(
        join(directory, "package.json"),
        `${entry.source}/package.json`,
      );
      const problems = [];
      if (!existsSync(join(directory, LOCKFILE_NAME))) {
        problems.push(
          `no ${LOCKFILE_NAME} at ${entry.source} (the server runs npm install, so its dependencies would float past the resolved commit)`,
        );
      }
      const id =
        typeof pkg.name === "string" ? deriveManifestId(pkg.name) : null;
      if (id !== name) {
        problems.push(
          `manifest id is "${String(id)}" (package name "${String(pkg.name)}"), not "${name}"`,
        );
      }
      if (!isMitCompatibleLicense(pkg.license)) {
        problems.push(
          `license "${String(pkg.license)}" is not MIT-compatible (${[...MIT_COMPATIBLE_LICENSES].join(", ")})`,
        );
      }
      return problems.length === 0
        ? { name, ok: true, license: pkg.license }
        : { name, ok: false, problem: problems.join("; ") };
    } catch (error) {
      return {
        name,
        ok: false,
        problem: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

export async function checkLettlandSeed({
  listPath,
  repository = LETTLAND_REPOSITORY_URL,
}) {
  const list = parseSeedList(readFileSync(listPath, "utf8"));
  const scratch = mkdtempSync(join(tmpdir(), "vbb-lettland-check-"));
  const checkout = join(scratch, "checkout");
  try {
    await execFileAsync("git", [
      "clone",
      "--quiet",
      "--single-branch",
      "--branch",
      list.ref,
      "--",
      repository,
      checkout,
    ]);
    const { stdout } = await execFileAsync("git", [
      "-C",
      checkout,
      "rev-parse",
      "HEAD",
    ]);
    return { results: checkCheckout(checkout, list), sha: stdout.trim() };
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if ((flag === "--list" || flag === "--repo") && value !== undefined) {
      options[flag === "--list" ? "listPath" : "repository"] = value;
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  return options;
}

async function main() {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const options = parseArguments(process.argv.slice(2));
  const { results, sha } = await checkLettlandSeed({
    listPath:
      options.listPath ?? join(repoRoot, LETTLAND_SEED_LIST_RELATIVE_PATH),
    repository: options.repository,
  });
  process.stdout.write(`lettland/bb-plugins at ${sha}\n`);
  for (const result of results) {
    process.stdout.write(
      result.ok
        ? `ok    ${result.name} (${result.license})\n`
        : `FAIL  ${result.name}: ${result.problem}\n`,
    );
  }
  if (results.some((result) => !result.ok)) process.exitCode = 1;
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
