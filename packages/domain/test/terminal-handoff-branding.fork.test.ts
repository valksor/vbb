import { describe, expect, it } from "vitest";
import { rewriteBrandText } from "@bb/domain/brand-text";
import { pluginCliCall, RESERVED_BB_CLI_COMMANDS } from "../src/plugin-cli.js";

describe("terminal handoff CLI branding", () => {
  it("brands and reserves the complete command word", () => {
    expect(rewriteBrandText("  bb terminal-handoff show id")).toBe(
      "  vbb terminal-handoff show id",
    );
    expect(RESERVED_BB_CLI_COMMANDS).toContain("terminal-handoff");
    expect(pluginCliCall("example", "terminal-handoff")).toBe(
      "vbb plugin run example",
    );
  });

  it("leaves similar unknown commands and prose unchanged", () => {
    const text = "  bb terminal-handoff-extra show id\nThe bb server is running.";
    expect(rewriteBrandText(text)).toBe(text);
    expect(RESERVED_BB_CLI_COMMANDS).not.toContain("terminal-handoff-extra");
    expect(pluginCliCall("example", "terminal-handoff-extra")).toBe(
      "vbb terminal-handoff-extra",
    );
  });
});
