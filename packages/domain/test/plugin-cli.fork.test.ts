import { describe, expect, it } from "vitest";
import {
  BRAND_APP_COMMANDS,
  BRAND_CLI,
  BRAND_PRODUCT,
  brandCommand,
  pluginCliCall,
  RESERVED_BB_CLI_COMMANDS,
} from "../src/plugin-cli.js";

describe("pluginCliCall", () => {
  it("names the vbb command for a plugin command with its own name", () => {
    expect(pluginCliCall("tasks-fork", "tasks")).toBe("vbb tasks");
  });

  it.each(RESERVED_BB_CLI_COMMANDS)(
    "routes the reserved name %s through plugin run",
    (name) => {
      expect(pluginCliCall("tasks-fork", name)).toBe(
        "vbb plugin run tasks-fork",
      );
    },
  );

  it.each(["start", "stop", "config", "env", "client", "host-daemon"])(
    "routes the app command name %s through plugin run, not the app command",
    (name) => {
      expect(pluginCliCall("tasks-fork", name)).toBe(
        "vbb plugin run tasks-fork",
      );
    },
  );

  it("lists exactly the six app commands", () => {
    expect([...BRAND_APP_COMMANDS].sort()).toEqual([
      "client",
      "config",
      "env",
      "host-daemon",
      "start",
      "stop",
    ]);
  });

  it("never prints the official bb command name", () => {
    for (const name of ["tasks", "thread", "status"]) {
      expect(pluginCliCall("p", name).startsWith("bb ")).toBe(false);
    }
  });
});

describe("brand names for browser-safe code", () => {
  it("uses vbb for the product and the command", () => {
    expect(BRAND_PRODUCT).toBe("vbb");
    expect(BRAND_CLI).toBe("vbb");
    expect(brandCommand("settings experiment serverMove true")).toBe(
      "vbb settings experiment serverMove true",
    );
  });
});
