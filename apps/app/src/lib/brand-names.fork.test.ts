import { describe, expect, it } from "vitest";
import {
  BRAND_CLI as CONFIG_BRAND_CLI,
  BRAND_PRODUCT as CONFIG_BRAND_PRODUCT,
  brandCommand as configBrandCommand,
} from "@bb/config/brand";
import {
  BRAND_CLI,
  BRAND_PRODUCT,
  brandCommand,
} from "@bb/domain/plugin-cli";

describe("browser-safe brand names", () => {
  it("match the server-side brand seam", () => {
    expect(BRAND_CLI).toBe(CONFIG_BRAND_CLI);
    expect(BRAND_PRODUCT).toBe(CONFIG_BRAND_PRODUCT);
    expect(brandCommand("plugin install <source>")).toBe(
      configBrandCommand("plugin install <source>"),
    );
  });
});
