import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BRAND_OFFICIAL_HOST_DAEMON_PORT,
  BRAND_OFFICIAL_SERVER_PORT,
  BRAND_PROD_HOST_DAEMON_PORT,
  BRAND_PROD_SERVER_PORT,
} from "../src/brand.fork.js";
import { loadHostDaemonPortValue, loadServerPortValue } from "../src/ports.js";
import {
  BB_PROD_HOST_DAEMON_PORT,
  BB_PROD_SERVER_PORT,
  resolveDevInstanceConfig,
} from "../src/runtime.js";

const PROD = { NODE_ENV: "production" } as const;
const DEV_CLOUD_PORT_BASE = 35_000;
const DEV_PORT_BUCKETS = 8_000;

function repoRootWithCloudPort(port: number): string {
  const offset = port - DEV_CLOUD_PORT_BASE;
  for (let index = 0; index < 2_000_000; index += 1) {
    const repoRoot = `/vbb-port-probe/${index}`;
    const hash = createHash("sha256").update(repoRoot).digest("hex");
    if (Number.parseInt(hash.slice(0, 8), 16) % DEV_PORT_BUCKETS === offset) {
      return repoRoot;
    }
  }
  throw new Error(`no repo root maps to cloud port ${port}`);
}

describe("vbb production ports", () => {
  it("defaults to its own ports, apart from official bb and bb Local", () => {
    expect(BRAND_PROD_SERVER_PORT).toBe(38986);
    expect(BRAND_PROD_HOST_DAEMON_PORT).toBe(38987);
    expect(BB_PROD_SERVER_PORT).toBe(BRAND_PROD_SERVER_PORT);
    expect(BB_PROD_HOST_DAEMON_PORT).toBe(BRAND_PROD_HOST_DAEMON_PORT);
    expect([38886, 38887]).not.toContain(BB_PROD_SERVER_PORT);
    expect([38886, 38887]).not.toContain(BB_PROD_HOST_DAEMON_PORT);
  });

  it("resolves the server and host daemon defaults from the brand", () => {
    expect(loadServerPortValue({ env: { ...PROD } })).toBe(38986);
    expect(loadHostDaemonPortValue({ env: { ...PROD } })).toBe(38987);
  });

  it("lets BB_SERVER_PORT and BB_HOST_DAEMON_PORT override the defaults", () => {
    expect(
      loadServerPortValue({ env: { ...PROD, BB_SERVER_PORT: "38886" } }),
    ).toBe(38886);
    expect(
      loadHostDaemonPortValue({
        env: { ...PROD, BB_HOST_DAEMON_PORT: "38887" },
      }),
    ).toBe(38887);
  });

  it("keeps dev cloud ports off the vbb and official bb production ports", () => {
    for (const [port, reserved] of [
      [BRAND_OFFICIAL_SERVER_PORT, 59_000],
      [BRAND_OFFICIAL_HOST_DAEMON_PORT, 59_001],
      [BB_PROD_SERVER_PORT, 59_002],
      [BB_PROD_HOST_DAEMON_PORT, 59_003],
    ] as const) {
      const repoRoot = repoRootWithCloudPort(port);
      expect(
        resolveDevInstanceConfig({ homeDir: "/home/vbb", repoRoot }).ports
          .cloudPort,
      ).toBe(reserved);
    }
    const unreserved = repoRootWithCloudPort(BB_PROD_SERVER_PORT + 2);
    expect(
      resolveDevInstanceConfig({ homeDir: "/home/vbb", repoRoot: unreserved })
        .ports.cloudPort,
    ).toBe(BB_PROD_SERVER_PORT + 2);
  });
});
