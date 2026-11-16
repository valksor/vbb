import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

const spawned: { stdout: PassThrough; finish: (output: string) => void }[] = [];

vi.mock("../src/spawn.js", () => ({
  spawnPortableOutputProcess: () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    spawned.push({
      stdout: child.stdout,
      finish: (output) => {
        child.stdout.end(output);
        setImmediate(() => child.emit("exit", 0));
      },
    });
    return child;
  },
}));

const { listProcessesWithCwdUnder } = await import("../src/cwd-processes.js");

afterEach(() => {
  spawned.splice(0);
});

it.skipIf(process.platform === "linux" || process.platform === "win32")(
  "serializes concurrent lsof sweeps and starts a fresh scan afterwards",
  async () => {
    const sweeps = ["/srv/a", "/srv/b", "/srv/c"].map((directory) =>
      listProcessesWithCwdUnder({ directories: [directory] }),
    );
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    spawned[0].finish("p101\nn/srv/a\np202\nn/srv/c/x\np303\nn/elsewhere\n");
    await vi.waitFor(() => expect(spawned).toHaveLength(2));
    spawned[1].finish("p101\nn/srv/a\np202\nn/srv/c/x\np303\nn/elsewhere\n");
    const results = await Promise.all(sweeps);
    expect(results.map((entries) => entries.map((e) => e.pid))).toEqual([
      [101],
      [],
      [202],
    ]);

    const later = listProcessesWithCwdUnder({ directories: ["/srv/a"] });
    await vi.waitFor(() => expect(spawned).toHaveLength(3));
    spawned[2].finish("");
    expect(await later).toEqual([]);
  },
);
