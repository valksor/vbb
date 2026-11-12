import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const harness = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "vbb-sibling-run.fork.mjs",
);
const scratchDirs: string[] = [];
const spawned: ChildProcess[] = [];

afterEach(() => {
  for (const child of spawned.splice(0)) {
    child.kill("SIGKILL");
  }
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vbb-sibling-run-"));
  scratchDirs.push(dir);
  return dir;
}

function runWrapper(
  childScript: string,
  scriptArgs: string[] = [],
): {
  exit: Promise<{ code: number | null; signal: string | null }>;
  wrapper: ChildProcess;
} {
  const wrapper = spawn(
    process.execPath,
    [
      "--conditions=source",
      "--import",
      "tsx",
      harness,
      childScript,
      ...scriptArgs,
    ],
    { cwd: repoRoot, stdio: "ignore" },
  );
  spawned.push(wrapper);
  const exit = new Promise<{ code: number | null; signal: string | null }>(
    (resolveExit) => {
      wrapper.once("exit", (code, signal) => resolveExit({ code, signal }));
    },
  );
  return { exit, wrapper };
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the child to be ready");
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
}

function writeChild(dir: string, name: string, source: string): string {
  const path = join(dir, name);
  writeFileSync(path, source);
  return path;
}

const TRAPPING_CHILD = `
const { writeFileSync } = require("node:fs");
const base = process.argv[2];
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    writeFileSync(base + ".got", signal);
    process.exit(signal === "SIGINT" ? 11 : 9);
  });
}
writeFileSync(base, "ready");
setTimeout(() => process.exit(0), 30000);
`;

describe("vbb sibling child handling", () => {
  it("passes the child's exit code through", async () => {
    const dir = scratchDir();
    const child = writeChild(dir, "exit.cjs", "process.exit(7);");

    expect(await runWrapper(child).exit).toEqual({ code: 7, signal: null });
  });

  it("exits with 128+n when the child ended on a signal", async () => {
    const dir = scratchDir();
    const child = writeChild(
      dir,
      "self-kill.cjs",
      'process.kill(process.pid, "SIGTERM");\nsetTimeout(() => {}, 30000);',
    );

    expect(await runWrapper(child).exit).toEqual({ code: 143, signal: null });
  });

  it.each([
    ["SIGTERM", 9],
    ["SIGINT", 11],
  ] as const)("forwards %s to the child", async (signal, childExitCode) => {
    const dir = scratchDir();
    const base = join(dir, "state");
    const child = writeChild(dir, "trap.cjs", TRAPPING_CHILD);
    const { exit, wrapper } = runWrapper(child, [base]);
    await until(() => existsSync(base));

    wrapper.kill(signal);

    expect(await exit).toEqual({ code: childExitCode, signal: null });
    expect(existsSync(`${base}.got`)).toBe(true);
  });
});
