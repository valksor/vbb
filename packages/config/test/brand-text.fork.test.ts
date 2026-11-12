import { BRAND_TEXT_CLI, BRAND_TEXT_NPM_PACKAGE } from "@bb/domain/brand-text";
import { describe, expect, it } from "vitest";
import { BRAND_CLI, BRAND_NPM_PACKAGE } from "../src/brand.fork.js";

describe("brand text names", () => {
  it("match the brand seam", () => {
    expect(BRAND_TEXT_CLI).toBe(BRAND_CLI);
    expect(BRAND_TEXT_NPM_PACKAGE).toBe(BRAND_NPM_PACKAGE);
  });
});
