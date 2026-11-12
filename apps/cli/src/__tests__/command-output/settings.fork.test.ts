import { describe, expect, it, vi } from "vitest";
import { defaultAppSettings } from "@bb/domain";
import {
  collectLogLines,
  collectLogPayloads,
  runCommand,
  setupCommandOutputTestEnvironment,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import { registerSettingsCommands } from "../../commands/settings.js";

describe("bb settings commands", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerSettingsCommands(program, () => "http://server");

  it("lists quick replies and reads their empty default through UI commands", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        preferences: {
          "composer.quickReplies": {
            value: ["continue", "run the tests\nthen report", "continue"],
            revision: 7,
          },
        },
      })
      .mockResolvedValueOnce({
        preferences: { "composer.quickReplies": { value: [], revision: 8 } },
      });
    stubServerApi({ "v1.preferences.ui.$get": list });
    await runCommand(["settings", "ui", "list", "--json"], register);
    await runCommand(
      ["settings", "ui", "get", "composer.quickReplies", "--json"],
      register,
    );
    expect(
      collectLogPayloads(vi.mocked(console.log)).map((value) =>
        JSON.parse(value),
      ),
    ).toEqual([
      {
        preferences: {
          "composer.quickReplies": {
            value: ["continue", "run the tests\nthen report", "continue"],
            revision: 7,
          },
        },
      },
      { key: "composer.quickReplies", value: [], revision: 8 },
    ]);
  });

  it("sets ordered quick replies with the fetched revision and resets to default", async () => {
    const quickReplies = [
      "continue",
      { text: "run the tests\nthen report", label: "tests" },
      "continue",
    ];
    const normalizedQuickReplies = [
      { text: "continue" },
      { text: "run the tests\nthen report", label: "tests" },
      { text: "continue" },
    ];
    const list = vi.fn(async () => ({
      preferences: { "composer.quickReplies": { value: [], revision: 8 } },
    }));
    const put = vi.fn(async ({ json }) => ({
      key: "composer.quickReplies",
      value: json.value,
      revision: 9,
    }));
    const reset = vi.fn(async () => ({
      key: "composer.quickReplies",
      value: [],
      revision: 10,
    }));
    stubServerApi({
      "v1.preferences.ui.$get": list,
      "v1.preferences.ui.:key.$put": put,
      "v1.preferences.ui.:key.$delete": reset,
    });
    await runCommand(
      [
        "settings",
        "ui",
        "set",
        "composer.quickReplies",
        JSON.stringify(quickReplies),
        "--json",
      ],
      register,
    );
    await runCommand(
      ["settings", "ui", "reset", "composer.quickReplies", "--json"],
      register,
    );
    expect(list).toHaveBeenCalledExactlyOnceWith({});
    expect(put).toHaveBeenCalledExactlyOnceWith({
      json: { expectedRevision: 8, value: normalizedQuickReplies },
      param: { key: "composer.quickReplies" },
    });
    expect(reset).toHaveBeenCalledExactlyOnceWith({
      param: { key: "composer.quickReplies" },
    });
    expect(
      collectLogPayloads(vi.mocked(console.log)).map((value) =>
        JSON.parse(value),
      ),
    ).toEqual([
      {
        key: "composer.quickReplies",
        value: normalizedQuickReplies,
        revision: 9,
      },
      { key: "composer.quickReplies", value: [], revision: 10 },
    ]);
  });

  it.each([
    { key: "providerTurnIdleWatchdogEnabled", value: "off", expected: false },
    { key: "providerTurnIdleNotifyMs", value: "300000", expected: 300_000 },
    {
      key: "providerTurnIdleInterruptMs",
      value: "43800000",
      expected: 43_800_000,
    },
  ] as const)(
    "updates watchdog setting $key through general settings",
    async ({ key, value, expected }) => {
      const put = vi.fn(async ({ json }) => json);
      stubServerApi({
        "v1.system.config.$get": vi.fn(async () => ({
          generalSettings: defaultAppSettings,
        })),
        "v1.settings.general.$put": put,
      });
      await runCommand(["settings", "general", key, value], register);
      expect(put).toHaveBeenCalledExactlyOnceWith({
        json: { ...defaultAppSettings, [key]: expected },
      });
    },
  );

  it("rejects a watchdog threshold that would equal the interrupt threshold", async () => {
    const put = vi.fn(async ({ json }) => json);
    stubServerApi({
      "v1.system.config.$get": vi.fn(async () => ({
        generalSettings: defaultAppSettings,
      })),
      "v1.settings.general.$put": put,
    });
    await expect(
      runCommand(
        ["settings", "general", "providerTurnIdleNotifyMs", "43200000"],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(put).not.toHaveBeenCalled();
  });

  describe("cold-storage", () => {
    const status = {
      autoVacuumMode: "none",
      coldThreadCount: 4,
      eligibleCount: 9,
      enabled: true,
      lastFailure: {
        attempts: 2,
        category: "insufficient_space",
        threadId: "thr_failed",
      },
      moveAfterDays: 7,
      movedBytes: 2048,
      nextRetryAt: null,
      pendingMoveCount: 3,
      restoredBytes: 100,
      returnedBytes: 0,
      storage: {
        databaseBytes: 5 * 1024 * 1024,
        databaseFreelistBytes: 1024,
        databaseWalBytes: 0,
        liveColdArchiveBytes: 4096,
        liveColdArchiveFiles: 2,
        obsoleteColdArchiveBytes: 0,
        obsoleteColdArchiveFiles: 0,
      },
    } as const;

    it.each([["show"], []])(
      "prints the status as text for settings cold-storage %s",
      async (...sub) => {
        const get = vi.fn(async () => status);
        stubServerApi({ "v1.cold-storage.status.$get": get });
        await runCommand(["settings", "cold-storage", ...sub], register);
        expect(get).toHaveBeenCalledOnce();
        const output = collectLogLines(vi.mocked(console.log)).join("\n");
        expect(output).toContain("Cold storage: on");
        expect(output).toContain("Move after: 7 days");
        expect(output).toContain("Eligible threads: 9");
        expect(output).toContain("Due now: 3");
        expect(output).toContain("In cold storage: 4");
        expect(output).toContain(
          "Last failure: not enough disk space, thread thr_failed, attempt 2",
        );
        expect(output).toContain("History moved: 2 KB");
        expect(output).toContain("Database file: 5 MB");
        expect(output).toContain("Cold archive files: 2 (4 KB)");
        expect(output).toContain("Database auto vacuum: off");
      },
    );

    const RETRY_AT = Date.UTC(2031, 0, 2, 3, 4, 5);
    it.each([
      {
        name: "a retry time in the future",
        override: {
          lastFailure: {
            attempts: 2,
            category: "io_error",
            threadId: "thr_retry",
          },
          nextRetryAt: RETRY_AT,
        },
        line: `Last failure: disk error, thread thr_retry, attempt 2, retry at ${new Date(RETRY_AT).toISOString()}`,
      },
      {
        name: "a retry time in the past",
        override: {
          lastFailure: {
            attempts: 1,
            category: "database_error",
            threadId: "thr_old",
          },
          nextRetryAt: 1_000,
        },
        line: "Last failure: database error, thread thr_old, attempt 1, retry pending",
      },
      {
        name: "a one day retention",
        override: { moveAfterDays: 1 },
        line: "Move after: 1 day",
      },
      {
        name: "a retention of never",
        override: { moveAfterDays: null },
        line: "Move after: never",
      },
    ])("formats $name in the status text", async ({ override, line }) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2030, 0, 1));
      stubServerApi({
        "v1.cold-storage.status.$get": vi.fn(async () => ({
          ...status,
          ...override,
        })),
      });
      await runCommand(["settings", "cold-storage"], register);
      expect(collectLogLines(vi.mocked(console.log))).toContain(line);
    });

    it("prints the status response with --json", async () => {
      stubServerApi({
        "v1.cold-storage.status.$get": vi.fn(async () => status),
      });
      await runCommand(["settings", "cold-storage", "--json"], register);
      expect(
        collectLogPayloads(vi.mocked(console.log)).map((value) =>
          JSON.parse(value),
        ),
      ).toEqual([status]);
    });

    it.each([
      {
        args: ["--enabled", "true"],
        json: { enabled: true },
        reply: { enabled: true, moveAfterDays: 7 },
      },
      {
        args: ["--move-after", "30"],
        json: { moveAfterDays: 30 },
        reply: { enabled: true, moveAfterDays: 30 },
      },
      {
        args: ["--move-after", "never"],
        json: { moveAfterDays: null },
        reply: { enabled: true, moveAfterDays: null },
      },
      {
        args: ["--enabled", "false", "--move-after", "3650"],
        json: { enabled: false, moveAfterDays: 3650 },
        reply: { enabled: false, moveAfterDays: 3650 },
      },
    ])(
      "sends $json for settings cold-storage set $args",
      async ({ args, json, reply }) => {
        const patch = vi.fn(async () => reply);
        stubServerApi({ "v1.cold-storage.settings.$patch": patch });
        await runCommand(
          ["settings", "cold-storage", "set", ...args, "--json"],
          register,
        );
        expect(patch).toHaveBeenCalledExactlyOnceWith({ json });
        expect(
          collectLogPayloads(vi.mocked(console.log)).map((value) =>
            JSON.parse(value),
          ),
        ).toEqual([reply]);
      },
    );

    it("prints the new settings after a successful set", async () => {
      stubServerApi({
        "v1.cold-storage.settings.$patch": vi.fn(async () => ({
          enabled: true,
          moveAfterDays: null,
        })),
      });
      await runCommand(
        ["settings", "cold-storage", "set", "--enabled", "true"],
        register,
      );
      expect(collectLogLines(vi.mocked(console.log))).toEqual([
        "Cold storage: on",
        "Move after: never",
      ]);
    });

    it.each([
      { args: [], message: "Pass --enabled, --move-after, or both." },
      { args: ["--enabled", "yes"], message: "true|false" },
      { args: ["--move-after", "0"], message: "1 to 3650" },
      { args: ["--move-after", "3651"], message: "1 to 3650" },
      { args: ["--move-after", "abc"], message: "1 to 3650" },
      { args: ["--move-after", "7.5"], message: "1 to 3650" },
    ])(
      "rejects settings cold-storage set $args before any request",
      async ({ args, message }) => {
        const patch = vi.fn(async () => ({ enabled: true, moveAfterDays: 7 }));
        stubServerApi({ "v1.cold-storage.settings.$patch": patch });
        await expect(
          runCommand(["settings", "cold-storage", "set", ...args], register),
        ).rejects.toThrow("process.exit:1");
        expect(patch).not.toHaveBeenCalled();
        expect(
          vi
            .mocked(console.error)
            .mock.calls.map((call) => call.join(" "))
            .join("\n"),
        ).toContain(message);
      },
    );
  });
});
