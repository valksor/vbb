import { describe, expect, it } from "vitest";
import { loadCliConfig } from "../src/cli.js";

const BASE = { NODE_ENV: "production" } as const;

describe("CLI server URL from the server port", () => {
  it("falls back to the default server URL when neither variable is set", () => {
    expect(loadCliConfig({ env: { ...BASE } }).BB_SERVER_URL).toBe(
      "http://127.0.0.1:38986",
    );
  });

  it("targets the configured server port when no server URL is set", () => {
    expect(
      loadCliConfig({ env: { ...BASE, BB_SERVER_PORT: "38896" } })
        .BB_SERVER_URL,
    ).toBe("http://127.0.0.1:38896");
  });

  it("lets an explicit server URL win over the server port", () => {
    expect(
      loadCliConfig({
        env: {
          ...BASE,
          BB_SERVER_PORT: "38896",
          BB_SERVER_URL: "http://localhost:9999",
        },
      }).BB_SERVER_URL,
    ).toBe("http://localhost:9999");
  });

  it("rejects an invalid server port instead of falling back", () => {
    expect(() =>
      loadCliConfig({ env: { ...BASE, BB_SERVER_PORT: "not-a-port" } }),
    ).toThrow(/BB_SERVER_PORT/u);
  });
});
