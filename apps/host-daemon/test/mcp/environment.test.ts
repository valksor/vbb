import { describe, expect, it } from "vitest";
import { resolveMcpEnvironment } from "../../src/mcp/environment.js";

describe("resolveMcpEnvironment", () => {
  it("interpolates only configured stdio environment values", () => {
    const resolved = resolveMcpEnvironment({
      config: { args: ["${TOKEN}"], command: "fixture", env: { TOKEN: "${SOURCE}" }, type: "stdio" },
      effectiveEnv: { HOME: "/home/test", SECRET: "not-inherited", SOURCE: "configured" },
      serverName: "fixture",
    });
    expect(resolved.env).toEqual({ HOME: "/home/test", TOKEN: "configured" });
    expect(resolved.headers).toEqual({});
  });

  it("does not interpolate literal command arguments", () => {
    const resolved = resolveMcpEnvironment({
      config: { args: ["${TOKEN}"], command: "${COMMAND}", env: {}, type: "stdio" },
      effectiveEnv: { TOKEN: "secret" },
      serverName: "fixture",
    });
    expect(resolved.env).toEqual({});
  });

  it("rejects missing configured references", () => {
    expect(() =>
      resolveMcpEnvironment({
        config: { args: [], command: "fixture", env: { TOKEN: "${MISSING}" }, type: "stdio" },
        effectiveEnv: {},
        serverName: "fixture",
      }),
    ).toThrow('MCP server "fixture" requires host environment variable "MISSING".');
  });

  it("keeps Unix names case-sensitive", () => {
    expect(
      resolveMcpEnvironment({
        config: { args: [], command: "fixture", env: { VALUE: "${token}" }, type: "stdio" },
        effectiveEnv: { TOKEN: "upper", token: "lower" },
        platform: "linux",
        serverName: "fixture",
      }).env.VALUE,
    ).toBe("lower");
  });

  it("matches Windows references case-insensitively", () => {
    expect(
      resolveMcpEnvironment({
        config: { args: [], command: "fixture", env: { VALUE: "${token}" }, type: "stdio" },
        effectiveEnv: { TOKEN: "upper" },
        platform: "win32",
        serverName: "fixture",
      }).env.VALUE,
    ).toBe("upper");
  });

  it("matches configured Windows names against lowercase host variables", () => {
    expect(
      resolveMcpEnvironment({
        config: { args: [], command: "fixture", env: { VALUE: "${TOKEN}" }, type: "stdio" },
        effectiveEnv: { token: "lower" },
        platform: "win32",
        serverName: "fixture",
      }).env.VALUE,
    ).toBe("lower");
  });
});
