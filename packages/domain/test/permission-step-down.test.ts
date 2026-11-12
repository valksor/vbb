import { describe, expect, it } from "vitest";
import { resolveSupportedPermissionModeAtOrBelow } from "../src/shared-types.js";

describe("resolveSupportedPermissionModeAtOrBelow", () => {
  it("keeps a supported mode", () => {
    expect(
      resolveSupportedPermissionModeAtOrBelow({
        permissionMode: "full",
        permissionModes: ["accept-edits", "auto", "full"],
      }),
    ).toBe("full");
  });

  it("steps down to the highest supported mode below an unsupported one", () => {
    expect(
      resolveSupportedPermissionModeAtOrBelow({
        permissionMode: "auto",
        permissionModes: ["accept-edits", "full"],
      }),
    ).toBe("accept-edits");
    expect(
      resolveSupportedPermissionModeAtOrBelow({
        permissionMode: "full",
        permissionModes: ["accept-edits", "auto"],
      }),
    ).toBe("auto");
  });

  it("uses the lowest supported mode above when nothing is at or below", () => {
    expect(
      resolveSupportedPermissionModeAtOrBelow({
        permissionMode: "accept-edits",
        permissionModes: ["full"],
      }),
    ).toBe("full");
    expect(
      resolveSupportedPermissionModeAtOrBelow({
        permissionMode: "accept-edits",
        permissionModes: ["full", "auto"],
      }),
    ).toBe("auto");
  });

  it("returns null when no mode is supported", () => {
    expect(
      resolveSupportedPermissionModeAtOrBelow({
        permissionMode: "auto",
        permissionModes: [],
      }),
    ).toBeNull();
  });
});
