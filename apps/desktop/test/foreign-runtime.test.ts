import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeBbAppRuntimeFile } from "@bb/config/app-runtime-file";
import { afterEach, describe, expect, it } from "vitest";
import {
  readForeignRuntimeDetails,
  type ForeignRuntimeDetails,
} from "../src/foreign-runtime.js";

const tempDirs: string[] = [];
const STARTED_AT = new Date(Date.now() - 30 * 60_000).toISOString();

async function createDataDir(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), "bb-foreign-runtime-"));
  tempDirs.push(dataDir);
  return dataDir;
}

async function writeRuntimeFile(args: {
  dataDir: string;
  entryPath?: string;
  pid?: number;
  serverUrl?: string;
  startedAt?: string;
}): Promise<void> {
  await writeBbAppRuntimeFile({
    dataDir: args.dataDir,
    entryPath: args.entryPath ?? "/opt/bb/bb-app.js",
    pid: args.pid ?? 4_242,
    serverUrl: args.serverUrl ?? "http://127.0.0.1:38886",
    startedAt: args.startedAt ?? STARTED_AT,
    surface: "web",
    version: "0.34.0",
  });
}

function detailsFor(dataDir: string): ForeignRuntimeDetails {
  return {
    dataDir,
    entryPath: "/opt/bb/bb-app.js",
    pid: 4_242,
    startedAt: STARTED_AT,
    surface: "web",
    version: "0.34.0",
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dataDir = tempDirs.pop();
    if (dataDir !== undefined) {
      await rm(dataDir, { force: true, recursive: true });
    }
  }
});

describe("readForeignRuntimeDetails", () => {
  it("describes the running bb when the runtime file matches the probed server", async () => {
    const dataDir = await createDataDir();
    await writeRuntimeFile({ dataDir });

    await expect(
      readForeignRuntimeDetails({
        dataDir,
        serverUrl: "http://127.0.0.1:38886",
      }),
    ).resolves.toEqual(detailsFor(dataDir));
  });

  it("ignores a runtime file left over from a run on a different port", async () => {
    const dataDir = await createDataDir();
    await writeRuntimeFile({ dataDir, serverUrl: "http://127.0.0.1:39999" });

    await expect(
      readForeignRuntimeDetails({
        dataDir,
        serverUrl: "http://127.0.0.1:38886",
      }),
    ).resolves.toBeNull();
  });

  it("returns null for a bb that writes no runtime file", async () => {
    const dataDir = await createDataDir();

    await expect(
      readForeignRuntimeDetails({
        dataDir,
        serverUrl: "http://127.0.0.1:38886",
      }),
    ).resolves.toBeNull();
  });
});
