// @vitest-environment jsdom
import { experimental_PluginRpcCallError } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { PluginContext } from "@/components/plugin/plugin-context";
import { createBbDesktopApi } from "../test/bb-desktop-test-utils";
import { resetServerChoicesForTests } from "./server-choices";
import type { BbDesktopServerChoice } from "@bb/desktop-contract";
import {
  callPluginRpc,
  fetchPluginSdkSettings,
  useRpc,
} from "./plugin-sdk-hooks";

describe("useRpc Desktop approval", () => {
  afterEach(() => {
    cleanup();
    delete window.bbDesktop;
    resetServerChoicesForTests();
    vi.restoreAllMocks();
  });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(PluginContext.Provider, { value: "auto-review" }, children);
  const desktop = () =>
    createBbDesktopApi({
      lastCheckedAt: null,
      latestVersion: null,
      pendingVersion: null,
      platform: "macos",
      updateAvailable: false,
      updateDownloaded: false,
      version: "test",
    });
  it("omits approval on browser and legacy Desktop", () => {
    expect(
      renderHook(() => useRpc(), { wrapper }).result.current
        .experimental_threadPreferenceApproval,
    ).toBeUndefined();
    cleanup();
    resetServerChoicesForTests();
    window.bbDesktop = desktop();
    expect(
      renderHook(() => useRpc(), { wrapper }).result.current
        .experimental_threadPreferenceApproval,
    ).toBeUndefined();
  });
  it("binds calls to the plugin and changes target identity when the server changes", async () => {
    const local: BbDesktopServerChoice = {
      id: "local",
      name: "Local",
      origin: "http://127.0.0.1:1234",
      kind: "local",
      active: true,
    };
    const remote: BbDesktopServerChoice = {
      id: "remote",
      name: "Remote",
      origin: "https://example.test",
      kind: "custom",
      active: false,
    };
    let listener: ((choices: BbDesktopServerChoice[]) => void) | undefined;
    let resolveChoices!: (choices: BbDesktopServerChoice[]) => void;
    const probe = vi.fn().mockResolvedValue(true);
    const confirm = vi.fn().mockResolvedValue("applied");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    window.bbDesktop = {
      ...desktop(),
      threadPreferenceApproval: { probe, confirm },
      listServerChoices: () =>
        new Promise((resolve) => {
          resolveChoices = resolve;
        }),
      onServerChoicesChange: (fn) => {
        listener = fn;
        return () => {};
      },
      selectServer: () => {},
    };
    const { result, rerender } = renderHook(() => useRpc(), { wrapper });
    expect(
      result.current.experimental_threadPreferenceApproval,
    ).toBeUndefined();
    await act(async () => {
      resolveChoices([local, remote]);
    });
    await waitFor(() =>
      expect(
        result.current.experimental_threadPreferenceApproval?.targetKey,
      ).toContain("local"),
    );
    const first = result.current.experimental_threadPreferenceApproval!;
    rerender();
    expect(result.current.experimental_threadPreferenceApproval).toBe(first);
    await first.probe("write");
    await first.confirm("write", { threadId: "t1", skipAutoReview: true });
    expect(probe).toHaveBeenCalledWith({
      pluginId: "auto-review",
      method: "write",
    });
    expect(confirm).toHaveBeenCalledWith({
      pluginId: "auto-review",
      method: "write",
      input: { threadId: "t1", skipAutoReview: true },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    act(() =>
      listener?.([
        { ...local, active: false },
        { ...remote, active: true },
      ]),
    );
    expect(
      result.current.experimental_threadPreferenceApproval?.targetKey,
    ).not.toBe(first.targetKey);
    const secondKey =
      result.current.experimental_threadPreferenceApproval!.targetKey;
    act(() => listener?.([local, remote]));
    expect(
      result.current.experimental_threadPreferenceApproval?.targetKey,
    ).toBe(first.targetKey);
    expect(
      result.current.experimental_threadPreferenceApproval?.targetKey,
    ).not.toBe(secondKey);
  });
});

type FetchLike = Parameters<typeof callPluginRpc>[0];

function jsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: () => Promise.resolve(body),
  };
}

describe("callPluginRpc", () => {
  it("posts JSON to the plugin's rpc route and returns the result", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () =>
      jsonResponse({ ok: true, result: { count: 3 } }),
    );
    const result = await callPluginRpc(fetchImpl, "my plugin", "listIssues", {
      q: "open",
    });
    expect(result).toEqual({ count: 3 });
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/v1/plugins/my%20plugin/rpc/listIssues",
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ q: "open" }),
      }),
    );
  });

  it("serializes an omitted input as null", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () =>
      jsonResponse({ ok: true, result: null }),
    );
    await callPluginRpc(fetchImpl, "demo", "ping");
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(init?.body).toBe("null");
  });

  it("surfaces { ok: false, error } as a thrown Error", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () =>
      jsonResponse({ ok: false, error: "handler exploded" }, false, 500),
    );
    await expect(callPluginRpc(fetchImpl, "demo", "boom")).rejects.toThrow(
      "handler exploded",
    );
  });

  it.each([
    ["forbidden", 403],
    ["not_found", 404],
    ["conflict", 409],
    ["invalid", 422],
    ["invalid_input", 400],
  ])(
    "preserves refusal %s and HTTP %s for useRpc and query hooks",
    async (code, status) => {
      const error = {
        code,
        message: "Caller cannot write",
        issues: [{ path: ["id"], message: "Unavailable" }],
      };
      const fetchImpl = vi.fn<FetchLike>(async () =>
        jsonResponse({ ok: false, error }, false, status),
      );
      await expect(
        callPluginRpc(fetchImpl, "private", "write"),
      ).rejects.toMatchObject({ ...error, status });
    },
  );

  it.each([
    ["future_refusal", "unknown_error", "future_refusal"],
    [undefined, "handler_error", undefined],
  ])(
    "normalizes server code %s to a typed client failure",
    async (serverCode, code, original) => {
      const fetchImpl = vi.fn<FetchLike>(async () =>
        jsonResponse(
          { ok: false, error: { code: serverCode, message: "Unavailable" } },
          false,
          500,
        ),
      );
      const error = await callPluginRpc(fetchImpl, "demo", "read").catch(
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(experimental_PluginRpcCallError);
      expect(error).toMatchObject({
        code,
        serverCode: original,
        message: "Unavailable",
        status: 500,
      });
    },
  );

  it("returns a typed transport failure when fetch rejects", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => {
      throw new TypeError("Failed to fetch");
    });
    const error = await callPluginRpc(fetchImpl, "demo", "read").catch(
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(experimental_PluginRpcCallError);
    expect(error).toMatchObject({
      code: "transport_error",
      message: "Failed to fetch",
    });
  });

  it("rejects cyclic and non-finite inputs before fetch", async () => {
    const fetchImpl = vi.fn<FetchLike>();
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    await expect(
      callPluginRpc(fetchImpl, "demo", "cyclic", cyclic),
    ).rejects.toThrow("cyclic");
    await expect(
      callPluginRpc(fetchImpl, "demo", "nonFinite", { value: Number.NaN }),
    ).rejects.toThrow("non-finite");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("falls back to an HTTP-status message for non-JSON failures", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => ({
      ok: false,
      status: 503,
      json: () => Promise.reject(new Error("not json")),
    }));
    await expect(callPluginRpc(fetchImpl, "demo", "boom")).rejects.toThrow(
      'rpc "boom" failed (HTTP 503)',
    );
  });
});

describe("fetchPluginSdkSettings", () => {
  it("keeps primitive setting values and excludes secret markers by shape", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () =>
      jsonResponse({
        ok: true,
        schema: {},
        values: {
          greeting: "hello",
          enabled: true,
          apiKey: { set: true },
          retries: 4,
        },
      }),
    );
    await expect(fetchPluginSdkSettings(fetchImpl, "demo")).resolves.toEqual({
      greeting: "hello",
      enabled: true,
      retries: 4,
    });
    expect(fetchImpl).toHaveBeenCalledWith("/api/v1/plugins/demo/settings");
  });

  it("returns null when settings are unavailable", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () =>
      jsonResponse({ ok: false, error: "not running" }, false, 404),
    );
    await expect(fetchPluginSdkSettings(fetchImpl, "demo")).resolves.toBeNull();
  });
});
