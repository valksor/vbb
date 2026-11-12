import {
  chmod,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

export async function withPluginTarget(product, callback) {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "vbb-plugin-target-")),
  );
  const log = path.join(root, "cli-environment.jsonl");
  const cli = path.join(root, "fake-vbb");
  await writeFile(
    cli,
    `#!${process.execPath}
const fs = require("node:fs");
const keys = ["BB_CLI", "BB_SERVER_URL", "BB_HOST_DAEMON_PORT", "BB_THREAD_ID", "BB_PROJECT_ID", "BB_ENVIRONMENT_ID"];
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), env: Object.fromEntries(keys.map((key) => [key, process.env[key] ?? null])) }) + "\\n");
process.stdout.write(process.argv.includes("list") ? JSON.stringify({ plugins: [] }) : JSON.stringify({ requested: "x" }));
`,
  );
  await chmod(cli, 0o755);
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(product === null ? { ok: true } : { ok: true, product }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const saved = Object.fromEntries(
    [
      "BB_SERVER_URL",
      "BB_SERVER_PORT",
      "BB_HOST_DAEMON_PORT",
      "BB_THREAD_ID",
      "BB_PROJECT_ID",
      "BB_ENVIRONMENT_ID",
      "BB_CLI",
    ].map((key) => [key, process.env[key]]),
  );
  process.env.BB_SERVER_URL = "http://127.0.0.1:38886";
  process.env.BB_HOST_DAEMON_PORT = "38887";
  process.env.BB_THREAD_ID = "thr_inherited";
  process.env.BB_PROJECT_ID = "proj_inherited";
  process.env.BB_ENVIRONMENT_ID = "env_inherited";
  process.env.BB_CLI = "/Applications/bb Local.app/bb";
  process.env.BB_SERVER_PORT = String(port);
  try {
    await callback({ cli, port, readLog: async () => {
      try {
        return (await readFile(log, "utf8"))
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
    } });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}
