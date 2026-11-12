import { execFile } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BRAND_NO_LAUNCHER_MESSAGE } from "@bb/config/brand";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const siblingEntry = resolve(here, "..", "src", "bin", "vbb-sibling.fork.ts");

interface BuildUtils {
  buildNodeEsmEntry(args: {
    cleanDist: boolean;
    entryPoint: string;
    executable: boolean;
    outfile: string;
    packageRoot: string;
    sourcemap: boolean;
  }): Promise<void>;
}

let root: string;

async function run(
  entry: string,
  args: string[],
  threadId = "",
): Promise<{ code: number; stderr: string; stdout: string }> {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    BB_THREAD_ID: threadId,
  };
  try {
    const { stderr, stdout } = await execFileAsync(
      process.execPath,
      [entry, ...args],
      { env: environment },
    );
    return { code: 0, stderr, stdout };
  } catch (error) {
    const failure = error as { code: number; stderr: string; stdout: string };
    return {
      code: failure.code,
      stderr: failure.stderr,
      stdout: failure.stdout,
    };
  }
}

function writeScript(path: string, label: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `process.stdout.write(${JSON.stringify(label)} + ":" + JSON.stringify(process.argv.slice(2)));\n`,
  );
  chmodSync(path, 0o755);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "vbb-shapes-"));
  const utils = (await import(
    pathToFileURL(join(repoRoot, "scripts", "build-utils.mjs")).href
  )) as BuildUtils;
  await utils.buildNodeEsmEntry({
    cleanDist: false,
    entryPoint: siblingEntry,
    executable: true,
    outfile: join(root, "withlauncher", "host-daemon", "dist", "vbb"),
    packageRoot: join(root, "withlauncher"),
    sourcemap: false,
  });
  writeScript(join(root, "withlauncher", "host-daemon", "dist", "bb"), "cli");
  writeScript(join(root, "withlauncher", "dist", "bb-app.js"), "launcher");
  mkdirSync(join(root, "bare"), { recursive: true });
  writeFileSync(
    join(root, "bare", "vbb"),
    readFileSync(join(root, "withlauncher", "host-daemon", "dist", "vbb")),
  );
  writeScript(join(root, "bare", "bb"), "cli");
}, 120_000);

afterAll(() => {
  rmSync(root, { force: true, recursive: true });
});

describe("the sibling vbb shape (host-daemon/dist/vbb, apps/cli/dist/vbb.js)", () => {
  it("routes CLI commands to the CLI file beside it", async () => {
    const entry = join(root, "withlauncher", "host-daemon", "dist", "vbb");
    expect(await run(entry, ["thread", "list", "--limit", "5"])).toMatchObject({
      code: 0,
      stdout: 'cli:["thread","list","--limit","5"]',
    });
    expect((await run(entry, ["help"])).stdout).toBe('cli:["help"]');
    expect((await run(entry, ["-V"])).stdout).toBe('cli:["-V"]');
  });

  it("routes launcher commands to the package launcher", async () => {
    const entry = join(root, "withlauncher", "host-daemon", "dist", "vbb");
    expect((await run(entry, ["client", "run-command", "on"])).stdout).toBe(
      'launcher:["client","run-command","on"]',
    );
    expect((await run(entry, ["--data-dir", "/x"])).stdout).toBe(
      'launcher:["--data-dir","/x"]',
    );
    expect((await run(entry, [])).stdout).toBe("launcher:[]");
  });

  it("prints combined help instead of starting a second app inside a thread", async () => {
    const entry = join(root, "withlauncher", "host-daemon", "dist", "vbb");
    expect((await run(entry, [], "thr_1")).stdout).toBe('cli:["--help"]');
  });

  it("tells the user what to run when there is no launcher", async () => {
    const entry = join(root, "bare", "vbb");
    const result = await run(entry, ["start"]);
    expect(result.code).toBe(1);
    expect(result.stderr.trim()).toBe(BRAND_NO_LAUNCHER_MESSAGE);
    expect(BRAND_NO_LAUNCHER_MESSAGE).toBe(
      "This vbb install has no app launcher here. Run `npx @valksor/vbb <command>` instead.",
    );
    expect((await run(entry, ["status"])).stdout).toBe('cli:["status"]');
  });
});

describe("every vbb shape reaches the dispatcher", () => {
  const read = (...segments: string[]): string =>
    readFileSync(join(repoRoot, ...segments), "utf8");

  it("builds the npm bin, the sibling file, and the source checkout script", () => {
    expect(read("packages/bb-app/src/bin/vbb.fork.ts")).toContain(
      "dispatchVbb",
    );
    expect(read("packages/bb-app/src/bin/vbb-sibling.fork.ts")).toContain(
      "dispatchVbb",
    );
    expect(read("packages/bb-app/scripts/build.mjs")).toContain(
      '"vbb.fork", "vbb.js"',
    );
    expect(read("apps/host-daemon/scripts/bundle-manifest.mjs")).toContain(
      "vbb-sibling.fork.ts",
    );
    expect(read("apps/cli/package.json")).toContain(
      "vbb-sibling.fork.ts dist/vbb.js",
    );
    expect(read("apps/cli/bin/vbb")).toContain("dist/vbb.js");
    expect(read("apps/host-daemon/scripts/build-bundles.mjs")).toContain(
      "vbb.cmd",
    );
    expect(read("packages/bb-app/package.json")).toContain(
      '"host-daemon/dist/vbb"',
    );
  });
});
