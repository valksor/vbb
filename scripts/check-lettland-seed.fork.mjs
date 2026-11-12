import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const PLUGIN_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;
const COLLECTION_MANIFEST_PATH = ".bb/plugins.json";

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

export function isMitCompatibleLicense(expression) {
  if (typeof expression !== "string") return false;
  const alternatives = expression
    .replace(/[()]/gu, " ")
    .split(/\s+OR\s+/u)
    .map((alternative) => alternative.trim())
    .filter((alternative) => alternative.length > 0);
  if (alternatives.length === 0) return false;
  return alternatives.some((alternative) =>
    alternative
      .split(/\s+AND\s+/u)
      .every((term) => MIT_COMPATIBLE_LICENSES.has(term.trim())),
  );
}

export function parseSeedList(raw) {
  const parsed = JSON.parse(raw);
  const problems = [];
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("the seed list must be a JSON object");
  }
  if (parsed.schemaVersion !== 1) problems.push("schemaVersion must be 1");
  if (typeof parsed.sha !== "string" || !COMMIT_SHA_PATTERN.test(parsed.sha)) {
    problems.push("sha must be a 40-character lowercase hex commit");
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
  return { plugins: parsed.plugins, sha: parsed.sha };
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
        problem: `not listed in ${COLLECTION_MANIFEST_PATH} at ${list.sha}`,
      };
    }
    try {
      const pkg = readJson(
        join(pluginDirectory(checkout, entry), "package.json"),
        `${entry.source}/package.json`,
      );
      const problems = [];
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
      "--no-checkout",
      "--",
      repository,
      checkout,
    ]);
    await execFileAsync("git", [
      "-C",
      checkout,
      "checkout",
      "--quiet",
      "--detach",
      list.sha,
    ]);
    return { results: checkCheckout(checkout, list), sha: list.sha };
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
