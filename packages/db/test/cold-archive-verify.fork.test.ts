import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ColdArchiveVerifierError,
  verifyColdArchiveDigestSync,
} from "../src/cold-archive-verify.fork.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-cold-verify-"));
  tempDirs.push(dir);
  return dir;
}

function describeArchive(plaintext: Buffer): {
  compressed: Buffer;
  digest: string;
  uncompressedBytes: number;
} {
  return {
    compressed: gzipSync(plaintext),
    digest: createHash("sha256").update(plaintext).digest("hex"),
    uncompressedBytes: plaintext.length,
  };
}

function writeArchive(content: string): {
  digest: string;
  path: string;
  uncompressedBytes: number;
} {
  const archive = describeArchive(Buffer.from(content));
  const path = join(makeTempDir(), "history.jsonl.gz");
  writeFileSync(path, archive.compressed);
  return { ...archive, path };
}

function failureOf(run: () => void): unknown {
  try {
    run();
  } catch (caught) {
    return caught;
  }
  return null;
}

describe("verifyColdArchiveDigestSync", () => {
  it("accepts a file that decompresses to the recorded digest and size", () => {
    const archive = writeArchive("line\n".repeat(1000));

    expect(() =>
      verifyColdArchiveDigestSync(archive.path, archive),
    ).not.toThrow();
  });

  it("rejects a digest or size mismatch as a plain content error", () => {
    const archive = writeArchive("line\n".repeat(1000));

    const error = failureOf(() =>
      verifyColdArchiveDigestSync(archive.path, {
        ...archive,
        digest: "0".repeat(64),
      }),
    );

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ColdArchiveVerifierError);
    expect(() =>
      verifyColdArchiveDigestSync(archive.path, {
        ...archive,
        uncompressedBytes: archive.uncompressedBytes + 1,
      }),
    ).toThrow(/decompresses to/u);
  });

  it.each([
    ["exits at once", "process.exit(0)"],
    ["throws while it starts", 'throw new Error("worker cannot start")'],
    ["never beats", "setInterval(() => undefined, 1000)"],
    [
      "stops its heartbeat by blocking its event loop",
      `
      const { workerData } = require("node:worker_threads");
      setInterval(() => Atomics.add(workerData.heartbeat, 0, 1), 100);
      setTimeout(() => {
        const end = Date.now() + 20000;
        while (Date.now() < end) {}
      }, 400);
      `,
    ],
  ])(
    "fails with a clear verifier error instead of hanging when the worker %s",
    (_label, workerSource) => {
      const archive = writeArchive("line\n".repeat(10));
      const startedAt = Date.now();

      const error = failureOf(() =>
        verifyColdArchiveDigestSync(archive.path, archive, {
          stallMs: 800,
          workerSource,
        }),
      );

      expect(error).toBeInstanceOf(ColdArchiveVerifierError);
      expect((error as Error).message).toMatch(
        /sent no heartbeat for \d+ seconds/u,
      );
      expect(Date.now() - startedAt).toBeLessThan(10_000);
    },
  );

  it("does not count a jump of the wall clock as a stalled worker", () => {
    const archive = writeArchive("line\n".repeat(10));
    const workerSource = `
      const { workerData } = require("node:worker_threads");
      Atomics.add(workerData.heartbeat, 0, 1);
      setTimeout(() => {
        workerData.port.postMessage({ ok: true, bytes: ${String(archive.uncompressedBytes)}, digest: "${archive.digest}" });
        Atomics.store(workerData.signal, 0, 1);
        Atomics.notify(workerData.signal, 0);
      }, 700);
    `;
    const realNow = Date.now.bind(Date);
    let calls = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => {
      calls += 1;
      return realNow() + calls * 6 * 3_600_000;
    });

    try {
      expect(() =>
        verifyColdArchiveDigestSync(archive.path, archive, { workerSource }),
      ).not.toThrow();
    } finally {
      clock.mockRestore();
    }
  });

  it("never fails a healthy verification because the source delivers data slowly", async () => {
    const plaintext = Buffer.from("slow history line\n".repeat(20_000));
    const archive = describeArchive(plaintext);
    const fifoPath = join(makeTempDir(), "slow.jsonl.gz");
    expect(spawnSync("mkfifo", [fifoPath]).status).toBe(0);
    const slices = 20;
    const sliceBytes = Math.ceil(archive.compressed.length / slices);
    const writer = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { closeSync, openSync, writeSync } from "node:fs";
        const [path, base64, sliceBytes] = process.argv.slice(1);
        const bytes = Buffer.from(base64, "base64");
        const descriptor = openSync(path, "w");
        for (let offset = 0; offset < bytes.length; offset += Number(sliceBytes)) {
          writeSync(descriptor, bytes.subarray(offset, offset + Number(sliceBytes)));
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
        closeSync(descriptor);
        `,
        fifoPath,
        archive.compressed.toString("base64"),
        String(sliceBytes),
      ],
      { stdio: "ignore" },
    );
    const finished = new Promise<void>((resolveFinished) => {
      writer.once("exit", () => resolveFinished());
    });
    const startedAt = Date.now();

    try {
      const outcome = await new Promise<unknown>((resolveOutcome) => {
        setTimeout(
          () =>
            resolveOutcome(
              failureOf(() =>
                verifyColdArchiveDigestSync(fifoPath, archive, {
                  heartbeatMs: 200,
                  stallMs: 1000,
                }),
              ),
            ),
          500,
        );
      });

      expect(outcome).toBeNull();
      expect(Date.now() - startedAt).toBeGreaterThan(30_000);
    } finally {
      writer.kill("SIGKILL");
      await finished;
    }
  }, 120_000);
});
