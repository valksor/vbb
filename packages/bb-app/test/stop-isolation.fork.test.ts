import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readBbAppRuntimeFile } from "@bb/config/app-runtime-file";
import { runBbApp } from "../src/launcher.js";

const scratchDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("vbb stop", () => {
  it("leaves an official bb-app-runtime.json and its process alone", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "vbb-stop-"));
    scratchDirs.push(dataDir);
    const officialPath = join(dataDir, "bb-app-runtime.json");
    const body = JSON.stringify({
      entryPath: process.argv[1] ?? "/official/bb-app.js",
      pid: process.pid,
      serverUrl: "http://127.0.0.1:38886",
      startedAt: new Date().toISOString(),
      surface: "web",
      version: "1.0.0",
    });
    writeFileSync(officialPath, body);
    const output: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    const kill = vi.spyOn(process, "kill");

    await runBbApp(["--data-dir", dataDir, "stop"]);

    expect(output.join("")).toContain(`No running vbb recorded in ${dataDir}`);
    expect(kill).not.toHaveBeenCalled();
    expect(readFileSync(officialPath, "utf8")).toBe(body);
    expect(await readBbAppRuntimeFile(dataDir)).toBeNull();
  });
});
