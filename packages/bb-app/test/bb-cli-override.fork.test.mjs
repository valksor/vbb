import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNodeEsmEntry } from "../../../scripts/build-utils.mjs";

const OFFICIAL_MARKER =
  "Written by bb: runs the bb command of the bb installed on this computer.";
let root;
let cliEntry;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "vbb-cli-override-"));
  cliEntry = join(root, "dist", "bb.js");
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await buildNodeEsmEntry({
    cleanDist: false,
    entryPoint: fileURLToPath(new URL("../src/bin/bb.ts", import.meta.url)),
    outfile: cliEntry,
    packageRoot: root,
    sourcemap: false,
  });
  const bundleDir = join(root, "host-daemon", "dist");
  await mkdir(join(bundleDir, "bb-chunks"), { recursive: true });
  for (const name of [
    "bb-chunks/fixture.js",
    "bb-provider-bridge-worker.mjs",
    "bb-parcel-watcher-child.mjs",
    "bb-plugin-host-worker.mjs",
    "daemon-bundle.mjs",
  ]) {
    await writeFile(join(bundleDir, name), "");
  }
  await writeFile(
    join(bundleDir, "bb"),
    `import { writeFileSync } from "node:fs";\nimport { join } from "node:path";\nwriteFileSync(join(process.env.TEST_MARKER_DIR, "bundled"), "ran");\n`,
  );
}, 30_000);

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function writeOverride(directory, { marker, vbbBeside }) {
  await mkdir(directory, { recursive: true });
  const script = join(directory, "bb");
  await writeFile(
    script,
    `#!/bin/sh\n${marker ? `# ${OFFICIAL_MARKER}\n` : ""}echo ran > "$TEST_MARKER_DIR/override"\n`,
  );
  await chmod(script, 0o755);
  if (vbbBeside) {
    await writeFile(join(directory, "vbb"), "");
  }
  return script;
}

async function runCli(bbCli) {
  const markerDir = await mkdtemp(join(root, "marker-"));
  const dataDir = await mkdtemp(join(root, "data-"));
  const child = spawn(process.execPath, [cliEntry, "status"], {
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith("BB_")),
      ),
      BB_CLI: bbCli,
      BB_DATA_DIR: dataDir,
      TEST_MARKER_DIR: markerDir,
    },
    stdio: "ignore",
  });
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  const read = (name) =>
    readFile(join(markerDir, name), "utf8").then(
      () => true,
      () => false,
    );
  return { bundled: await read("bundled"), override: await read("override") };
}

it("ignores a BB_CLI that is not vbb's own and runs vbb's bundled CLI", async () => {
  const foreign = await writeOverride(join(root, "foreign"), {
    marker: false,
    vbbBeside: false,
  });

  expect(await runCli(foreign)).toEqual({ bundled: true, override: false });
});

it("ignores a BB_CLI that carries official bb's launcher marker, even with a vbb file beside it", async () => {
  const official = await writeOverride(join(root, "shared"), {
    marker: true,
    vbbBeside: true,
  });

  expect(await runCli(official)).toEqual({ bundled: true, override: false });
});

it("runs a BB_CLI that is vbb's own", async () => {
  const ours = await writeOverride(join(root, "ours"), {
    marker: false,
    vbbBeside: true,
  });

  expect(await runCli(ours)).toEqual({ bundled: false, override: true });
});
