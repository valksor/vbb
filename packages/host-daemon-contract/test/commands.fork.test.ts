import { describe, expect, it } from "vitest";
import {
  coreHostDaemonCommandRegistry,
  hostDaemonCommandRegistry,
} from "../src/commands.js";
import { forkHostDaemonCommandRegistry } from "../src/commands.fork.js";
import { hostDaemonCommandQuiescePolicyByType } from "../src/quiesce-policy.fork.js";

const MCP_COMMAND_TYPES = [
  "mcp.session.prepare",
  "mcp.session.dispose",
  "mcp.session.recover",
  "mcp.tools.call",
  "mcp.resources.list",
  "mcp.resources.read",
  "mcp.prompts.list",
  "mcp.prompts.get",
  "mcp.authorization.start",
  "mcp.authorization.finish",
  "mcp.authorization.cancel",
  "mcp.authorization.disconnect",
] as const;

const MCP_QUIESCE_POLICIES = {
  "mcp.session.prepare": "execution-start",
  "mcp.session.dispose": "allowed",
  "mcp.session.recover": "allowed",
  "mcp.tools.call": "execution-start",
  "mcp.resources.list": "execution-start",
  "mcp.resources.read": "execution-start",
  "mcp.prompts.list": "execution-start",
  "mcp.prompts.get": "execution-start",
  "mcp.authorization.start": "execution-start",
  "mcp.authorization.finish": "execution-start",
  "mcp.authorization.cancel": "allowed",
  "mcp.authorization.disconnect": "allowed",
} as const;

describe("fork command registry seam", () => {
  it("keeps fork command keys disjoint from core command keys", () => {
    const coreKeys = new Set(Object.keys(coreHostDaemonCommandRegistry));
    const collisions = Object.keys(forkHostDaemonCommandRegistry).filter(
      (key) => coreKeys.has(key),
    );
    expect(collisions).toEqual([]);
  });

  it("merges core and fork registries without dropping entries", () => {
    expect(Object.keys(hostDaemonCommandRegistry).length).toBe(
      Object.keys(coreHostDaemonCommandRegistry).length +
        Object.keys(forkHostDaemonCommandRegistry).length,
    );
  });

  it("registers the twelve non-retryable MCP RPC commands with quiesce policy", () => {
    const mcpCommandTypes = Object.keys(coreHostDaemonCommandRegistry)
      .filter((type) => type.startsWith("mcp."))
      .sort();

    expect(mcpCommandTypes).toEqual([...MCP_COMMAND_TYPES].sort());
    expect(mcpCommandTypes).toHaveLength(12);

    for (const type of MCP_COMMAND_TYPES) {
      const descriptor = coreHostDaemonCommandRegistry[type];
      expect(descriptor.transport, type).toBe("onlineRpc");
      expect(descriptor.retryable, type).toBe(false);
      expect(hostDaemonCommandQuiescePolicyByType[type], type).toBe(
        MCP_QUIESCE_POLICIES[type],
      );
    }
  });
});
