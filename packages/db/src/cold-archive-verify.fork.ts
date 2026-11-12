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

digestOf(workerData.path)
  .catch((error) => ({
    message: error instanceof Error ? error.message : String(error),
    ok: false,
  }))
  .then((outcome) => {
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

function decompressedDigestSync(path: string): VerifyOutcome {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(VERIFY_WORKER_SOURCE, {
    eval: true,
    transferList: [port2],
    workerData: { path, port: port2, signal },
  });
  try {
    Atomics.wait(signal, 0, 0);
    const received = receiveMessageOnPort(port1);
    if (received === undefined) {
      return { message: "the verifier returned no result", ok: false };
    }
    if (!isVerifyOutcome(received.message)) {
      return { message: "the verifier returned an invalid result", ok: false };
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
): void {
  const outcome = decompressedDigestSync(path);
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
