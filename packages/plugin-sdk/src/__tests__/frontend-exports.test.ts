import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import * as frontendRuntime from "../app.js";
import {
  experimental_findingSchema,
  experimental_getFindingGate,
} from "../index.js";
import { installTestPluginRuntime } from "../testing/app.js";

const RUNTIME_ONLY_COMPAT_EXPORTS = [
  "useComposerView",
  "experimental_useSidebarThreadActions",
];

function declarationValueExports(declarations: string): string[] {
  const match = declarations.match(/^export \{ ([^}]+) \};$/mu);
  expect(match, "frontend declaration value exports").not.toBeNull();
  return (match?.[1].split(", ") ?? []).sort();
}

describe("frontend plugin SDK export parity", () => {
  it("exposes the shared finding contract through the test runtime", () => {
    const host = globalThis as typeof globalThis & {
      __bbPluginRuntime?: { pluginSdkApp?: unknown };
    };
    const previous = host.__bbPluginRuntime;
    try {
      installTestPluginRuntime();
      const runtime = host.__bbPluginRuntime
        ?.pluginSdkApp as typeof frontendRuntime;
      expect(runtime.experimental_findingSchema).toBe(
        experimental_findingSchema,
      );
      expect(runtime.experimental_getFindingGate).toBe(
        experimental_getFindingGate,
      );
      const finding = runtime.experimental_findingSchema.parse({
        source: "policy",
        key: "policy:example",
        title: "Policy",
        severity: "info",
        status: "open",
        gates: { merge: "warn" },
      });
      expect(
        frontendRuntime.experimental_getFindingGate(finding, "merge"),
      ).toBe("warn");
      expect(runtime.experimental_getFindingGate(finding, "merge")).toBe(
        "warn",
      );
    } finally {
      if (previous === undefined) delete host.__bbPluginRuntime;
      else host.__bbPluginRuntime = previous;
    }
  });

  it("declares every public runtime value except the compatibility exports", async () => {
    const declarations = await readFile(
      new URL("../../bundled-types/bb-plugin-sdk-app.d.ts", import.meta.url),
      "utf8",
    );
    const declared = declarationValueExports(declarations);
    const runtime = Object.keys(frontendRuntime).sort();

    expect(declared).toEqual(
      runtime.filter((name) => !RUNTIME_ONLY_COMPAT_EXPORTS.includes(name)),
    );
    for (const name of RUNTIME_ONLY_COMPAT_EXPORTS) {
      expect(runtime).toContain(name);
      expect(declared).not.toContain(name);
    }
  });
});
