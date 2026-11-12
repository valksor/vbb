import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNodeEsmEntry } from "../../../scripts/build-utils.mjs";

let root;
let launcher;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "vbb-daemon-record-"));
  launcher = join(root, "dist", "bb-app.js");
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await buildNodeEsmEntry({
    cleanDist: false,
    entryPoint: fileURLToPath(new URL("../src/bin/bb-app.ts", import.meta.url)),
    outfile: launcher,
    packageRoot: root,
    sourcemap: false,
  });
  const bundleDir = join(root, "host-daemon", "dist");
  await mkdir(join(bundleDir, "bb-chunks"), { recursive: true });
  for (const name of [
    "bb",
    "bb-chunks/fixture.js",
    "bb-provider-bridge-worker.mjs",
    "bb-parcel-watcher-child.mjs",
    "bb-plugin-host-worker.mjs",
  ]) {
    await writeFile(join(bundleDir, name), "");
  }
  await writeFile(
    join(bundleDir, "daemon-bundle.mjs"),
    `
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
writeFileSync(join(process.env.BB_DATA_DIR, "daemon-pid"), String(process.pid));
createServer((_request, response) => {
  response.end(JSON.stringify({
    connected: true,
    hostId: process.env.BB_HOST_ID,
    serverUrl: process.env.BB_SERVER_URL,
  }));
}).listen(Number(process.env.BB_HOST_DAEMON_PORT), "127.0.0.1");
`,
  );
}, 30_000);

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function waitForFile(path, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

it("vbb host-daemon writes the ownership record for the daemon it started", async () => {
  const dataDir = await mkdtemp(join(root, "data-"));
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const child = spawn(
    process.execPath,
    [
      launcher,
      "host-daemon",
      "--data-dir",
      dataDir,
      "--host-daemon-port",
      String(port),
      "--host-id",
      "record-test",
      "--enroll-key",
      "test-enrollment",
      "--server-url",
      "https://server.example.test",
    ],
    {
      env: Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith("BB_")),
      ),
      stdio: "ignore",
    },
  );
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code));
  });
  try {
    const daemonPid = Number(
      await waitForFile(join(dataDir, "daemon-pid"), 20_000),
    );
    const record = JSON.parse(
      await waitForFile(join(dataDir, "vbb", "host-daemon.json"), 20_000),
    );
    expect(record.pid).toBe(daemonPid);
    expect(record.launcherPid).toBe(child.pid);
    expect(
      record.entryPath.endsWith(
        join("host-daemon", "dist", "daemon-bundle.mjs"),
      ),
    ).toBe(true);
    expect(Number.isNaN(Date.parse(record.startedAt))).toBe(false);
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
}, 60_000);
