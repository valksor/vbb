import { describe, expect, expectTypeOf, it } from "vitest";
import { probeClaudeInitialization } from "./initialization-probe.js";

type ProbeArgs = Parameters<typeof probeClaudeInitialization>[0];

describe("probeClaudeInitialization settings file", () => {
  it("lets callers omit the settings file or pick one explicitly", () => {
    expectTypeOf<ProbeArgs["settingsFile"]>().toEqualTypeOf<
      string | null | undefined
    >();
    expect(true).toBe(true);
  });
});
