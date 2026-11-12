import { describe, expect, it } from "vitest";
import { npmPrefixBbAppRoots } from "./package-layout.js";

describe("npmPrefixBbAppRoots", () => {
  it("looks under the artifact name and the vbb npm name", () => {
    expect(npmPrefixBbAppRoots("/opt/npm")).toEqual([
      "/opt/npm/lib/node_modules/bb-app",
      "/opt/npm/lib/node_modules/@valksor/vbb",
    ]);
  });
});
