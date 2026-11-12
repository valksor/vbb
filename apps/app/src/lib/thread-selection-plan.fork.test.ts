import { describe, expect, it } from "vitest";
import { isArchiveRunningStatus } from "./thread-selection-plan.fork";

describe("isArchiveRunningStatus", () => {
  it.each(["starting", "active", "stopping"] as const)(
    "treats a %s thread as running",
    (status) => {
      expect(isArchiveRunningStatus(status)).toBe(true);
    },
  );

  it("treats an idle thread as not running", () => {
    expect(isArchiveRunningStatus("idle")).toBe(false);
  });
});
