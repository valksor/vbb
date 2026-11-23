import { describe, expect, it, vi } from "vitest";
import {
  retryWhileHistoryRestores,
  waitForHistoryRestore,
} from "../src/history-restore-wait.fork.js";
import { createBbSdk } from "../src/core.js";
import { BbHttpError } from "../src/http-error.js";
import { createHttpTransport } from "../src/transport-http.js";

function httpError(code: string, details?: object) {
  return new BbHttpError({
    body: { code, details, message: "Stored message" },
    code,
    message: "Stored message",
    status: 503,
  });
}

describe("retryWhileHistoryRestores", () => {
  it("re-issues the request after each pending answer and reports progress", async () => {
    const run = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(httpError("history_not_loaded"))
      .mockRejectedValueOnce(
        httpError("restore_in_progress", { processedRows: 2, totalRows: 9 }),
      )
      .mockResolvedValueOnce("done");
    const sleep = vi.fn(async () => {});
    const onProgress = vi.fn();
    await expect(
      retryWhileHistoryRestores(run, { onProgress, pollMs: 5, sleep }),
    ).resolves.toBe("done");
    expect(run).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(onProgress.mock.calls.map(([progress]) => progress)).toEqual([
      { processedRows: null, stage: "not_loaded", totalRows: null },
      { processedRows: 2, stage: "restoring", totalRows: 9 },
    ]);
  });

  it("stops at once on a failure state and on any other error", async () => {
    const sleep = vi.fn(async () => {});
    const failed = httpError("restore_failed");
    await expect(
      retryWhileHistoryRestores(async () => Promise.reject(failed), { sleep }),
    ).rejects.toBe(failed);
    const permanent = httpError("history_unavailable");
    await expect(
      retryWhileHistoryRestores(async () => Promise.reject(permanent), {
        sleep,
      }),
    ).rejects.toBe(permanent);
    const other = new Error("offline");
    await expect(
      retryWhileHistoryRestores(async () => Promise.reject(other), { sleep }),
    ).rejects.toBe(other);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("gives up with the last pending error once the deadline passes", async () => {
    let clock = 0;
    const pending = httpError("restore_busy");
    const run = vi.fn(async () => Promise.reject(pending));
    await expect(
      retryWhileHistoryRestores(run, {
        now: () => clock,
        pollMs: 1_000,
        sleep: async (ms) => {
          clock += ms;
        },
        timeoutMs: 2_500,
      }),
    ).rejects.toBe(pending);
    expect(run).toHaveBeenCalledTimes(4);
  });
});

describe("waitForHistoryRestore", () => {
  it("polls until the history is ready and reports row progress", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce({ processedRows: 1, state: "restoring", totalRows: 4 })
      .mockRejectedValueOnce(httpError("restore_busy"))
      .mockResolvedValueOnce({ state: "ready" });
    const onProgress = vi.fn();
    await expect(
      waitForHistoryRestore(run, { onProgress, sleep: async () => {} }),
    ).resolves.toEqual({ state: "ready" });
    expect(onProgress.mock.calls.map(([progress]) => progress)).toEqual([
      { processedRows: 1, stage: "restoring", totalRows: 4 },
      { processedRows: null, stage: "busy", totalRows: null },
    ]);
  });

  it("fails with the stored reason when the restore fails", async () => {
    const failed = httpError("restore_failed");
    await expect(
      waitForHistoryRestore(async () => Promise.reject(failed), {
        sleep: async () => {},
      }),
    ).rejects.toBe(failed);
  });

  it("stops waiting at the deadline", async () => {
    let clock = 0;
    await expect(
      waitForHistoryRestore(
        async () => ({ processedRows: 1, state: "restoring", totalRows: 4 }),
        {
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          timeoutMs: 2_000,
        },
      ),
    ).rejects.toThrow("still running on the server");
  });
});

describe("threads.unarchive on a cold thread", () => {
  it("waits for the restore and unarchives once the history is ready", async () => {
    let calls = 0;
    const requests: string[] = [];
    const sdk = createBbSdk({
      transport: createHttpTransport({
        baseUrl: "http://bb.test",
        runtime: "node",
        fetch: async (input, init) => {
          const request = new Request(input, init);
          requests.push(`${request.method} ${new URL(request.url).pathname}`);
          calls += 1;
          if (calls === 1) {
            return Response.json(
              {
                code: "restore_in_progress",
                details: { processedRows: 3, totalRows: 10 },
                message: "Restoring",
              },
              { status: 503 },
            );
          }
          return Response.json({ ok: true });
        },
      }),
    });
    const progress: unknown[] = [];
    await expect(
      sdk.threads.unarchive({
        experimental_onHistoryRestore: (state) => progress.push(state),
        threadId: "thr_cold",
      }),
    ).resolves.toEqual({ ok: true });
    expect(requests).toEqual([
      "POST /api/v1/threads/thr_cold/unarchive",
      "POST /api/v1/threads/thr_cold/unarchive",
    ]);
    expect(progress).toEqual([
      { processedRows: 3, stage: "restoring", totalRows: 10 },
    ]);
  });
});
