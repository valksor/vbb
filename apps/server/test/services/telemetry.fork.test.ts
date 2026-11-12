import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadServerConfig } from "@bb/config/server";
import { createTelemetryService } from "../../src/services/system/telemetry.js";

const SHIPPED_KEY = loadServerConfig({
  env: { NODE_ENV: "production" },
}).BB_POSTHOG_API_KEY;

function createTestLogger() {
  return { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() };
}

describe("telemetry in vbb", () => {
  let dataDir: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "vbb-telemetry-"));
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(dataDir, { force: true, recursive: true });
  });

  it("ships with an empty key", () => {
    expect(
      loadServerConfig({ env: { NODE_ENV: "production" } }).BB_POSTHOG_API_KEY,
    ).toBe("");
  });

  it("is off with the empty key: nothing is sent and no feature-flag identity exists", async () => {
    const telemetry = await createTelemetryService({
      apiKey: SHIPPED_KEY,
      appInstall: null,
      appSurface: "web",
      appVersion: "1.2.3",
      dataDir,
      enabled: true,
      logger: createTestLogger(),
      telemetryEnabled: true,
    });

    telemetry.capture({ name: "app_started" });

    expect(telemetry.isEnabled()).toBe(false);
    expect(telemetry.featureFlagIdentity()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is on with an explicit key", async () => {
    const telemetry = await createTelemetryService({
      apiKey: "phc_explicit",
      appInstall: null,
      appSurface: "web",
      appVersion: "1.2.3",
      dataDir,
      enabled: true,
      logger: createTestLogger(),
      telemetryEnabled: true,
    });

    telemetry.capture({ name: "app_started" });

    expect(telemetry.isEnabled()).toBe(true);
    expect(telemetry.featureFlagIdentity()).toMatchObject({
      apiKey: "phc_explicit",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("makes no feature-flags request through the setup guide with the empty key", async () => {
    const { createSetupGuideExperiment } =
      await import("../../src/services/system/setup-guide-experiment.js");
    const telemetry = await createTelemetryService({
      apiKey: SHIPPED_KEY,
      appInstall: null,
      appSurface: "web",
      appVersion: "1.2.3",
      dataDir,
      enabled: true,
      logger: createTestLogger(),
      telemetryEnabled: true,
    });
    const experiment = await createSetupGuideExperiment({
      dataDir,
      fetch: fetchMock as typeof globalThis.fetch,
      flagTimeoutMs: 50,
      logger: createTestLogger(),
      override: null,
      telemetry,
    });

    await experiment.resolve();
    await experiment.recordExposure("first_run");

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
