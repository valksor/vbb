import { describe, expect, it } from "vitest";
import { systemConfigResponseSchema } from "@bb/server-contract";
import { readJson } from "../helpers/json.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";
import { createNoopTelemetryService } from "../../src/services/system/telemetry.js";

async function readConfig(harness: TestAppHarness) {
  return systemConfigResponseSchema.parse(
    await readJson(await harness.app.request("/api/v1/system/config")),
  );
}

describe("system config telemetryAvailable", () => {
  it("is false when the server has no telemetry key", async () => {
    await withTestHarness(async (harness) => {
      expect((await readConfig(harness)).telemetryAvailable).toBe(false);
    });
  });

  it("is true when the server can send telemetry", async () => {
    await withTestHarness(async (harness) => {
      harness.deps.telemetry = {
        ...createNoopTelemetryService(),
        featureFlagIdentity: () => ({ apiKey: "phc_test", distinctId: "id" }),
      };

      expect((await readConfig(harness)).telemetryAvailable).toBe(true);
    });
  });
});
