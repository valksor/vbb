import { describe, expect, it } from "vitest";
import { createBbSdk } from "../src/core.js";
import { createHttpTransport } from "../src/transport-http.js";

function createSdk(handler: (request: Request) => Response) {
  const requests: Request[] = [];
  const sdk = createBbSdk({
    transport: createHttpTransport({
      baseUrl: "http://bb.test",
      runtime: "node",
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        return handler(request);
      },
    }),
  });
  return { requests, sdk };
}

describe("experimental_coldStorage", () => {
  it("reads status and settings from their routes", async () => {
    const { requests, sdk } = createSdk((request) =>
      Response.json(
        request.url.endsWith("/status")
          ? { eligibleCount: 3 }
          : { enabled: false, moveAfterDays: 7 },
      ),
    );
    await expect(sdk.experimental_coldStorage.status()).resolves.toEqual({
      eligibleCount: 3,
    });
    await expect(sdk.experimental_coldStorage.settings()).resolves.toEqual({
      enabled: false,
      moveAfterDays: 7,
    });
    expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET http://bb.test/api/v1/cold-storage/status",
      "GET http://bb.test/api/v1/cold-storage/settings",
    ]);
  });

  it("patches only the supplied settings", async () => {
    const { requests, sdk } = createSdk(() =>
      Response.json({ enabled: true, moveAfterDays: null }),
    );
    await expect(
      sdk.experimental_coldStorage.updateSettings({
        enabled: true,
        moveAfterDays: null,
      }),
    ).resolves.toEqual({ enabled: true, moveAfterDays: null });
    expect(requests[0]?.method).toBe("PATCH");
    expect(requests[0]?.url).toBe("http://bb.test/api/v1/cold-storage/settings");
    await expect(requests[0]?.json()).resolves.toEqual({
      enabled: true,
      moveAfterDays: null,
    });
  });

  it("propagates a validation error", async () => {
    const { sdk } = createSdk(() =>
      Response.json(
        { code: "invalid_request", message: "moveAfterDays too small" },
        { status: 400 },
      ),
    );
    await expect(
      sdk.experimental_coldStorage.updateSettings({ moveAfterDays: 0 }),
    ).rejects.toThrow("moveAfterDays too small");
  });
});

describe("threads.experimental_restoreHistory", () => {
  it("posts to the history restore path and returns the state", async () => {
    const { requests, sdk } = createSdk(() =>
      Response.json({ processedRows: 1, state: "restoring", totalRows: 4 }),
    );
    await expect(
      sdk.threads.experimental_restoreHistory({ threadId: "thr_1" }),
    ).resolves.toEqual({ processedRows: 1, state: "restoring", totalRows: 4 });
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.url).toBe(
      "http://bb.test/api/v1/threads/thr_1/history/restore",
    );
  });

  it("propagates a failed restore as an error", async () => {
    const { sdk } = createSdk(() =>
      Response.json(
        { code: "history_unavailable", message: "The stored history file is missing" },
        { status: 409 },
      ),
    );
    await expect(
      sdk.threads.experimental_restoreHistory({ threadId: "thr_1" }),
    ).rejects.toThrow("The stored history file is missing");
  });
});
