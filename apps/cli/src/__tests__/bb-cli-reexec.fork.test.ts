import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { maybeReexecViaBbCli } from "../bb-cli-reexec.js";

describe("maybeReexecViaBbCli with a BB_CLI from another product", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vbb-reexec-"));
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  async function writeCli(directory: string, name: string): Promise<string> {
    const path = join(directory, name);
    await writeFile(path, "#!/bin/sh\nexit 0\n");
    await chmod(path, 0o755);
    return path;
  }

  it("ignores a BB_CLI that has no vbb file beside it", async () => {
    const current = await writeCli(tempRoot, "current");
    const target = await writeCli(tempRoot, "official-bb");
    const reexec = vi.fn();
    maybeReexecViaBbCli({
      env: { BB_CLI: target },
      currentExecutablePath: current,
      reexec,
    });
    expect(reexec).not.toHaveBeenCalled();
  });

  it("follows a BB_CLI that sits beside a vbb file", async () => {
    const current = await writeCli(tempRoot, "current");
    const target = await writeCli(tempRoot, "bb");
    await writeCli(tempRoot, "vbb");
    const reexec = vi.fn();
    maybeReexecViaBbCli({
      env: { BB_CLI: target },
      currentExecutablePath: current,
      reexec,
    });
    expect(reexec).toHaveBeenCalledOnce();
  });
});
