import { describe, expect, it, vi } from "vitest";
import {
  probeBbServer,
  waitForCompatibleServer,
  type ServerProbeFetch,
} from "../src/server-probe.js";

const CONFIG = {
  dataDir: "/data",
  hostDaemonPort: 38_887,
  voiceTranscriptionEnabled: false,
};

describe("probeBbServer product check", () => {
  it.each([
    ["official bb health without a product", { ok: true }],
    ["another product", { ok: true, product: "bb" }],
  ])("classifies %s as incompatible", async (_name, health) => {
    const fetchImpl = vi
      .fn<ServerProbeFetch>()
      .mockResolvedValueOnce(Response.json(health));

    const result = await probeBbServer({
      fetchImpl,
      serverUrl: "http://127.0.0.1:38886",
      timeoutMs: 100,
    });

    expect(result).toEqual({
      kind: "incompatible",
      reason: "/health does not report product vbb",
      serverUrl: "http://127.0.0.1:38886",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("attaches to a vbb server", async () => {
    const fetchImpl = vi
      .fn<ServerProbeFetch>()
      .mockResolvedValueOnce(Response.json({ ok: true, product: "vbb" }))
      .mockResolvedValueOnce(Response.json(CONFIG));

    await expect(
      probeBbServer({
        fetchImpl,
        serverUrl: "http://127.0.0.1:38886",
        timeoutMs: 100,
      }),
    ).resolves.toEqual({
      dataDir: "/data",
      kind: "compatible",
      serverUrl: "http://127.0.0.1:38886",
    });
  });

  it("reports unavailable when nothing answers", async () => {
    const fetchImpl = vi
      .fn<ServerProbeFetch>()
      .mockRejectedValue(new Error("ECONNREFUSED"));

    const result = await probeBbServer({
      fetchImpl,
      serverUrl: "http://127.0.0.1:38886",
      timeoutMs: 100,
    });

    expect(result.kind).toBe("unavailable");
  });
});

describe("waitForCompatibleServer with a database backup", () => {
  it("keeps waiting past the timeout while the backup makes progress", async () => {
    let backupDone = false;
    const fetchImpl = vi
      .fn<ServerProbeFetch>()
      .mockImplementation(async (input) => {
        if (!backupDone) {
          throw new Error("blocked");
        }
        return input.endsWith("/health")
          ? Response.json({ ok: true, product: "vbb" })
          : Response.json(CONFIG);
      });
    let checks = 0;
    const backupWatcher = vi.fn(() => {
      checks += 1;
      if (checks === 3) {
        backupDone = true;
      }
      return 30;
    });

    const result = await waitForCompatibleServer({
      backupWatcher,
      fetchImpl,
      intervalMs: 5,
      serverUrl: "http://127.0.0.1:38886",
      timeoutMs: 20,
    });

    expect(result.kind).toBe("compatible");
    expect(backupWatcher.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("fails like before when the backup is stalled", async () => {
    const result = await waitForCompatibleServer({
      backupWatcher: () => null,
      fetchImpl: vi
        .fn<ServerProbeFetch>()
        .mockRejectedValue(new Error("blocked by the backup")),
      intervalMs: 5,
      serverUrl: "http://127.0.0.1:38886",
      timeoutMs: 20,
    });

    expect(result.kind).toBe("unavailable");
    expect(result).toMatchObject({
      reason: expect.stringContaining("Timed out after 20ms"),
    });
  });

  it("grants a full window after a finished backup", async () => {
    const backupWatcher = vi
      .fn<() => number | "finished" | null>()
      .mockReturnValueOnce("finished")
      .mockReturnValue(null);
    const fetchImpl = vi
      .fn<ServerProbeFetch>()
      .mockRejectedValue(new Error("migrating"));

    const started = Date.now();
    const result = await waitForCompatibleServer({
      backupWatcher,
      fetchImpl,
      intervalMs: 5,
      serverUrl: "http://127.0.0.1:38886",
      timeoutMs: 40,
    });

    expect(result.kind).toBe("unavailable");
    expect(Date.now() - started).toBeGreaterThanOrEqual(70);
    expect(backupWatcher.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
