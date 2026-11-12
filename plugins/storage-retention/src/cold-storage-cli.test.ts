import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server.js";

const STATUS = {
  autoVacuumMode: "none",
  coldThreadCount: 2,
  eligibleCount: 5,
  enabled: false,
  lastFailure: null,
  moveAfterDays: 7,
  movedBytes: 100,
  nextRetryAt: null,
  pendingMoveCount: 0,
  restoredBytes: 10,
  returnedBytes: 0,
  storage: {
    databaseBytes: 1,
    databaseFreelistBytes: 0,
    databaseWalBytes: 0,
    liveColdArchiveBytes: 2,
    liveColdArchiveFiles: 2,
    obsoleteColdArchiveBytes: 0,
    obsoleteColdArchiveFiles: 0,
  },
} as const;

describe("storage cold CLI", () => {
  it("prints the status the SDK returns", async () => {
    const host = createFakePluginHost({
      pluginId: "storage-retention",
      sdk: {
        experimental_coldStorage: { status: async () => STATUS },
      },
    });
    try {
      plugin(host.bb);
      const result = await host.harness.runCli(["cold", "status"]);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout ?? "")).toEqual(STATUS);
    } finally {
      await host.harness.dispose();
    }
  });

  it("shows the settings without flags and updates only the flags given", async () => {
    const updates: unknown[] = [];
    const host = createFakePluginHost({
      pluginId: "storage-retention",
      sdk: {
        experimental_coldStorage: {
          settings: async () => ({ enabled: false, moveAfterDays: 7 }),
          updateSettings: async (update) => {
            updates.push(update);
            return { enabled: true, moveAfterDays: 7 };
          },
        },
      },
    });
    try {
      plugin(host.bb);
      const shown = await host.harness.runCli(["cold", "settings"]);
      expect(JSON.parse(shown.stdout ?? "")).toEqual({
        enabled: false,
        moveAfterDays: 7,
      });
      expect(updates).toEqual([]);
      await host.harness.runCli(["cold", "settings", "--enabled", "true"]);
      await host.harness.runCli(["cold", "settings", "--move-after", "never"]);
      await host.harness.runCli(["cold", "settings", "--move-after", "30"]);
      expect(updates).toEqual([
        { enabled: true },
        { moveAfterDays: null },
        { moveAfterDays: 30 },
      ]);
    } finally {
      await host.harness.dispose();
    }
  });

  it("rejects malformed flag values before calling the SDK", async () => {
    const updates: unknown[] = [];
    const host = createFakePluginHost({
      pluginId: "storage-retention",
      sdk: {
        experimental_coldStorage: {
          updateSettings: async (update) => {
            updates.push(update);
            return { enabled: true, moveAfterDays: 7 };
          },
        },
      },
    });
    try {
      plugin(host.bb);
      for (const args of [
        ["--enabled", "yes"],
        ["--move-after", "soon"],
        ["--move-after", "-3"],
      ]) {
        const result = await host.harness.runCli(["cold", "settings", ...args]);
        expect(result.exitCode).toBe(1);
      }
      expect(updates).toEqual([]);
    } finally {
      await host.harness.dispose();
    }
  });

  it("reports a server validation failure with a non-zero exit", async () => {
    const host = createFakePluginHost({
      pluginId: "storage-retention",
      sdk: {
        experimental_coldStorage: {
          updateSettings: async () => {
            throw new Error("moveAfterDays too large");
          },
        },
      },
    });
    try {
      plugin(host.bb);
      const result = await host.harness.runCli([
        "cold",
        "settings",
        "--move-after",
        "99999",
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("moveAfterDays too large");
    } finally {
      await host.harness.dispose();
    }
  });
});
