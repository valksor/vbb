import { describe, expect, expectTypeOf, it } from "vitest";
import {
  experimental_findingSchema,
  experimental_getFindingGate,
} from "../index.js";
import type {
  ExperimentalFinding,
  ExperimentalFindingPhase,
} from "../index.js";
import type {
  ExperimentalFinding as FrontendFinding,
  ExperimentalFindingPhase as FrontendPhase,
} from "../app.js";

const finding: ExperimentalFinding = {
  source: "auto-review",
  key: "policy:missing-plan",
  title: "Missing plan",
  severity: "blocker",
  status: "open",
  gates: {},
};

describe("finding contract", () => {
  it("preserves valid text and accepts optional locations", () => {
    const located = {
      ...finding,
      source: " source ",
      title: " title ",
      originalSeverity: " High ",
      file: " file ",
      line: 2,
      reason: " reason ",
      security: true,
    };
    expect(experimental_findingSchema.parse(located)).toEqual(located);
    expect(experimental_findingSchema.parse(finding)).toEqual(finding);
    expectTypeOf<FrontendFinding>().toEqualTypeOf<ExperimentalFinding>();
    expectTypeOf<FrontendPhase>().toEqualTypeOf<ExperimentalFindingPhase>();
  });

  it.each([
    ...["blocker", "high", "medium", "low", "info"].map((severity) => ({
      severity,
    })),
    ...["open", "fixed", "false-positive"].map((status) => ({
      status,
      reason: "valid",
    })),
    ...["plan", "code", "commit", "merge"].flatMap((phase) =>
      ["block", "warn"].map((value) => ({ gates: { [phase]: value } })),
    ),
    {
      source: "x".repeat(80),
      key: "a" + "-".repeat(79),
      title: "x".repeat(200),
      originalSeverity: "x".repeat(80),
      file: "x".repeat(300),
      reason: "x".repeat(300),
    },
  ])("accepts valid fields %#", (fields) => {
    expect(
      experimental_findingSchema.safeParse({ ...finding, ...fields }).success,
    ).toBe(true);
  });

  it.each([
    { source: "" },
    { source: "  " },
    { source: "x".repeat(81) },
    { key: "" },
    { key: "A" },
    { key: "-a" },
    { key: "a b" },
    { key: "a\n" },
    { key: "a".repeat(81) },
    { title: "" },
    { title: " \n" },
    { title: "x".repeat(201) },
    { severity: "critical" },
    { status: "ignored" },
    { originalSeverity: "" },
    { originalSeverity: " " },
    { originalSeverity: "x".repeat(81) },
    { file: "" },
    { file: " " },
    { file: "x".repeat(301) },
    { line: 1 },
    { file: "a", line: 0 },
    { file: "a", line: -1 },
    { file: "a", line: 1.5 },
    { reason: "x".repeat(301) },
    { status: "false-positive" },
    { status: "false-positive", reason: " \n" },
    { security: "true" },
    { extra: true },
    { gates: { deploy: "block" } },
    { gates: { plan: "allow" } },
    { gates: null },
  ])("rejects invalid fields %#", (fields) => {
    expect(
      experimental_findingSchema.safeParse({ ...finding, ...fields }).success,
    ).toBe(false);
  });

  it.each(["open", "fixed", "false-positive"] as const)(
    "applies gates only for %s findings",
    (status) => {
      for (const phase of ["plan", "code", "commit", "merge"] as const) {
        for (const entry of ["block", "warn", undefined] as const) {
          const gates = entry === undefined ? {} : { [phase]: entry };
          const input: ExperimentalFinding = {
            ...finding,
            status,
            gates,
            ...(status === "false-positive"
              ? { reason: "Not applicable" }
              : {}),
          };
          expect(experimental_getFindingGate(input, phase)).toBe(
            status === "open" ? (entry ?? null) : null,
          );
        }
      }
    },
  );

  it("uses explicit gates regardless of severity and security", () => {
    for (const severity of [
      "blocker",
      "high",
      "medium",
      "low",
      "info",
    ] as const) {
      for (const security of [true, false]) {
        expect(
          experimental_getFindingGate(
            { ...finding, severity, security, gates: { commit: "warn" } },
            "commit",
          ),
        ).toBe("warn");
        expect(
          experimental_getFindingGate(
            {
              ...finding,
              severity,
              security,
              status: "fixed",
              gates: { merge: "block" },
            },
            "merge",
          ),
        ).toBeNull();
      }
    }
  });

  it("represents the missing-plan exception through supplied gates", () => {
    const input = experimental_findingSchema.parse({
      ...finding,
      gates: { code: "warn", commit: "warn", merge: "block" },
    });
    expect(experimental_getFindingGate(input, "plan")).toBeNull();
    expect(experimental_getFindingGate(input, "code")).toBe("warn");
    expect(experimental_getFindingGate(input, "commit")).toBe("warn");
    expect(experimental_getFindingGate(input, "merge")).toBe("block");
  });
});
