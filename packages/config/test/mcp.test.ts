import { describe, expect, it } from "vitest";
import { parseMcpConfig } from "../src/mcp.js";

const path = "/tmp/mcp.json";
const sentinel = "credential-sentinel-value";

function parse(value: unknown) {
  return parseMcpConfig(JSON.stringify(value), path);
}

describe("MCP configuration", () => {
  it("accepts missing and empty server records", () => {
    expect(parseMcpConfig("{}", path)).toEqual({ mcpServers: {} });
    expect(parse({ mcpServers: {} })).toEqual({ mcpServers: {} });
  });

  it("normalizes all transports without changing literal strings", () => {
    expect(
      parse({
        mcpServers: {
          local: {
            args: ["--literal=${NAME}", "$(not-a-shell)"],
            command: "/bin/mcp",
            env: { TOKEN: "${NAME}" },
          },
          remote: {
            headers: { Authorization: `Bearer ${sentinel}` },
            oauth: {
              clientId: "client",
              clientMetadataUrl: "https://client.example/metadata",
              clientSecret: sentinel,
              scopes: ["tools"],
            },
            type: "http",
            url: "https://mcp.example/mcp?literal=${NAME}",
          },
          legacy: { type: "sse", url: "http://localhost:3000/sse" },
        },
      }),
    ).toEqual({
      mcpServers: {
        local: {
          args: ["--literal=${NAME}", "$(not-a-shell)"],
          command: "/bin/mcp",
          env: { TOKEN: "${NAME}" },
          type: "stdio",
        },
        remote: {
          headers: { Authorization: "Bearer credential-sentinel-value" },
          oauth: {
            clientId: "client",
            clientMetadataUrl: "https://client.example/metadata",
            clientSecret: sentinel,
            scopes: ["tools"],
          },
          type: "http",
          url: "https://mcp.example/mcp?literal=${NAME}",
        },
        legacy: {
          headers: {},
          oauth: null,
          type: "sse",
          url: "http://localhost:3000/sse",
        },
      },
    });
  });

  it("supplies omitted transport defaults", () => {
    expect(parse({ mcpServers: { local: { command: "mcp" } } })).toEqual({
      mcpServers: {
        local: { args: [], command: "mcp", env: {}, type: "stdio" },
      },
    });
    expect(
      parse({
        mcpServers: { remote: { type: "http", url: "https://mcp.example" } },
      }),
    ).toEqual({
      mcpServers: {
        remote: {
          headers: {},
          oauth: null,
          type: "http",
          url: "https://mcp.example",
        },
      },
    });
  });

  it("rejects invalid JSON before duplicate keys and schema validation", () => {
    expect(() => parseMcpConfig('{"mcpServers":', path)).toThrow(
      `Invalid MCP configuration at ${path}: invalid JSON.`,
    );
    expect(() => parseMcpConfig('{"mcpServers": {},}', path)).toThrow(
      `Invalid MCP configuration at ${path}: invalid JSON.`,
    );
    expect(() =>
      parseMcpConfig('{/* comment */"mcpServers": {}}', path),
    ).toThrow(`Invalid MCP configuration at ${path}: invalid JSON.`);
  });

  it("rejects duplicate keys at every object level", () => {
    expect(() =>
      parseMcpConfig(
        '{"mcpServers":{"one":{"command":"first"},"one":{"command":"second"}}}',
        path,
      ),
    ).toThrow(`duplicate object key at $.mcpServers.one.`);
    expect(() =>
      parseMcpConfig(
        '{"mcpServers":{"remote":{"type":"http","url":"https://mcp.example","headers":{"Authorization":"first","Authorization":"second"}}}}',
        path,
      ),
    ).toThrow(
      `duplicate object key at $.mcpServers.remote.headers.Authorization.`,
    );
  });

  it("rejects prototype keys without removing ordinary names", () => {
    expect(() =>
      parseMcpConfig(
        '{"mcpServers":{"__proto__":{"command":"fixture"}}}',
        path,
      ),
    ).toThrow(`$.mcpServers.__proto__ (invalid_key).`);
    expect(() =>
      parseMcpConfig(
        '{"mcpServers":{"local":{"command":"fixture","env":{"__proto__":"value"}}}}',
        path,
      ),
    ).toThrow(`$.mcpServers.local.env.__proto__ (invalid_key).`);
    expect(() =>
      parseMcpConfig(
        '{"mcpServers":{"remote":{"type":"http","url":"https://mcp.example","headers":{"__proto__":"value"}}}}',
        path,
      ),
    ).toThrow(`$.mcpServers.remote.headers.__proto__ (invalid_key).`);
    expect(
      parseMcpConfig(
        '{"mcpServers":{"constructor":{"command":"fixture"}}}',
        path,
      ).mcpServers.constructor,
    ).toMatchObject({ command: "fixture", type: "stdio" });
  });

  it("rejects unknown fields, invalid types, and mixed transports without leaking credentials", () => {
    for (const value of [
      { unexpected: sentinel },
      { mcpServers: { local: { command: 1 } } },
      { mcpServers: { local: { command: "mcp", url: "https://mcp.example" } } },
      {
        mcpServers: {
          remote: { command: "mcp", type: "http", url: "https://mcp.example" },
        },
      },
    ]) {
      expect(() => parse(value)).toThrow(
        `Invalid MCP configuration at ${path}:`,
      );
      try {
        parse(value);
      } catch (error) {
        if (error instanceof Error) {
          expect(error.message).not.toContain(sentinel);
        }
      }
    }
  });

  it("reports selected transport fields without configuration values", () => {
    expect(() => parse({ mcpServers: { local: { command: 1 } } })).toThrow(
      `$.mcpServers.local.command (invalid_type).`,
    );
    expect(() =>
      parse({
        mcpServers: {
          remote: {
            command: sentinel,
            type: "http",
            url: "https://mcp.example",
          },
        },
      }),
    ).toThrow(`$.mcpServers.remote.command (unrecognized_keys).`);
  });
});
