import {
  MessageChannel,
  Worker,
  receiveMessageOnPort,
} from "node:worker_threads";

export interface ColdArchiveDigestExpectation {
  digest: string;
  uncompressedBytes: number;
}

type VerifyOutcome =
  | { bytes: number; digest: string; ok: true }
  | { message: string; ok: false };

export class ColdArchiveVerifierError extends Error {}

const DEFAULT_STALL_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 1_000;
const POLL_MS = 100;

export interface ColdArchiveVerifyOptions {
  heartbeatMs?: number;
  stallMs?: number;
  workerSource?: string;
}

const VERIFY_WORKER_SOURCE = `
const { workerData } = require("node:worker_threads");
const { createReadStream } = require("node:fs");
const { createGunzip } = require("node:zlib");
const { createHash } = require("node:crypto");
const { pipeline } = require("node:stream/promises");

async function digestOf(path) {
  const hash = createHash("sha256");
  let bytes = 0;
  await pipeline(createReadStream(path), createGunzip(), async (source) => {
    for await (const chunk of source) {
      hash.update(chunk);
      bytes += chunk.length;
    }
  });
  return { bytes, digest: hash.digest("hex"), ok: true };
}

const heartbeat = setInterval(() => {
  Atomics.add(workerData.heartbeat, 0, 1);
  Atomics.notify(workerData.heartbeat, 0);
}, workerData.heartbeatMs);

digestOf(workerData.path)
  .catch((error) => ({
    message: error instanceof Error ? error.message : String(error),
    ok: false,
  }))
  .then((outcome) => {
    clearInterval(heartbeat);
    workerData.port.postMessage(outcome);
    Atomics.store(workerData.signal, 0, 1);
    Atomics.notify(workerData.signal, 0);
  });
`;

function isVerifyOutcome(value: unknown): value is VerifyOutcome {
  if (typeof value !== "object" || value === null || !("ok" in value)) {
    return false;
  }
  return value.ok === true
    ? "bytes" in value &&
        typeof value.bytes === "number" &&
        "digest" in value &&
        typeof value.digest === "string"
    : "message" in value && typeof value.message === "string";
}

function decompressedDigestSync(
  path: string,
  options: ColdArchiveVerifyOptions,
): VerifyOutcome {
  const stallMs = options.stallMs ?? DEFAULT_STALL_MS;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const heartbeat = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(options.workerSource ?? VERIFY_WORKER_SOURCE, {
    eval: true,
    transferList: [port2],
    workerData: {
      heartbeat,
      heartbeatMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
      path,
      port: port2,
      signal,
    },
  });
  worker.on("error", () => undefined);
  try {
    let lastBeat = 0;
    let lastBeatAt = performance.now();
    while (Atomics.wait(signal, 0, 0, POLL_MS) === "timed-out") {
      const current = Atomics.load(heartbeat, 0);
      if (current !== lastBeat) {
        lastBeat = current;
        lastBeatAt = performance.now();
      } else if (performance.now() - lastBeatAt >= stallMs) {
        throw new ColdArchiveVerifierError(
          `the verifier worker sent no heartbeat for ${String(Math.round(stallMs / 1000))} seconds; it may have crashed, run out of memory, or stopped responding`,
        );
      }
    }
    const received = receiveMessageOnPort(port1);
    if (received === undefined) {
      throw new ColdArchiveVerifierError("the verifier returned no result");
    }
    if (!isVerifyOutcome(received.message)) {
      throw new ColdArchiveVerifierError(
        "the verifier returned an invalid result",
      );
    }
    return received.message;
  } finally {
    port1.close();
    void worker.terminate();
  }
}

export function verifyColdArchiveDigestSync(
  path: string,
  expected: ColdArchiveDigestExpectation,
  options: ColdArchiveVerifyOptions = {},
): void {
  const outcome = decompressedDigestSync(path, options);
  if (!outcome.ok) {
    throw new Error(`could not be decompressed: ${outcome.message}`);
  }
  if (outcome.bytes !== expected.uncompressedBytes) {
    throw new Error(
      `decompresses to ${String(outcome.bytes)} bytes but ${String(expected.uncompressedBytes)} are recorded`,
    );
  }
  if (outcome.digest !== expected.digest) {
    throw new Error("does not match its recorded digest");
  }
}
