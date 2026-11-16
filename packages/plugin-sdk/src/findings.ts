import { z } from "zod";

const nonblank = (max: number) => z.string().max(max).regex(/\S/);
const gate = z.enum(["block", "warn"]);
const gates = z
  .object({
    plan: gate.optional(),
    code: gate.optional(),
    commit: gate.optional(),
    merge: gate.optional(),
  })
  .strict();

/** Validate a shared quality, policy, or security finding. Reject unknown fields and preserve valid text. Producers assign phase gates. */
export const experimental_findingSchema = z
  .object({
    source: nonblank(80),
    key: z.string().regex(/^[a-z0-9][a-z0-9._:/-]{0,79}(?![\s\S])/),
    title: nonblank(200),
    severity: z.enum(["blocker", "high", "medium", "low", "info"]),
    originalSeverity: nonblank(80).optional(),
    status: z.enum(["open", "fixed", "false-positive"]),
    file: nonblank(300).optional(),
    line: z.number().int().positive().optional(),
    reason: z.string().max(300).optional(),
    security: z.boolean().optional(),
    gates,
  })
  .strict()
  .refine(
    (finding) => finding.line === undefined || finding.file !== undefined,
    {
      path: ["line"],
      message: "Line requires a file.",
    },
  )
  .refine(
    (finding) =>
      finding.status !== "false-positive" ||
      (finding.reason !== undefined && /\S/.test(finding.reason)),
    {
      path: ["reason"],
      message: "A false positive requires a nonblank reason.",
    },
  );

/** A validated finding and its producer-assigned phase gates. */
export type ExperimentalFinding = z.infer<typeof experimental_findingSchema>;
/** A phase for which a finding can declare a gate. */
export type ExperimentalFindingPhase = keyof ExperimentalFinding["gates"];

/** Return the declared phase gate for an open finding, or null for a resolved finding or an absent phase. This lookup does not authorize an action. */
export function experimental_getFindingGate(
  finding: ExperimentalFinding,
  phase: ExperimentalFindingPhase,
): "block" | "warn" | null {
  return finding.status === "open" ? (finding.gates[phase] ?? null) : null;
}
