import { describe, expect, it } from "vitest";
import { resolveClaudeCodeProfiles } from "./profiles.js";

const LOGIN = { id: "work", displayName: "Work", configDir: "~/.claude-work" };
const TOKEN = {
  id: "glm",
  displayName: "GLM",
  authTokenFile: "~/.config/bb/glm.token",
  env: {
    ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
    ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.3[1m]",
  },
};

const BAD_ICON_WARNING = (n: number) =>
  `Claude Code profile #${n} has an icon that is not a shipped icon (accepted names: glm, work). A save with this value is refused. A stored value of this kind shows the default icon.`;

function resolve(...entries: unknown[]) {
  return resolveClaudeCodeProfiles(JSON.stringify(entries));
}

describe("resolveClaudeCodeProfiles icons", () => {
  it.each(["glm", "work"] as const)(
    "keeps the %s icon on a login and a token profile",
    (icon) => {
      const result = resolve({ ...LOGIN, icon }, { ...TOKEN, icon });

      expect(result.warnings).toEqual([]);
      expect(result.profiles).toEqual([
        { ...LOGIN, icon },
        { ...TOKEN, icon },
      ]);
    },
  );

  it("leaves a profile without an icon without an icon key", () => {
    const result = resolve(LOGIN, TOKEN);

    expect(result.warnings).toEqual([]);
    for (const profile of result.profiles) {
      expect(profile).not.toHaveProperty("icon");
    }
  });

  it.each([
    ["an unknown name", "nope"],
    ["another plugin's icon", "provider-acp/glm"],
    ["a different case", "GLM"],
    ["a number", 3],
    ["null", null],
    ["a boolean", true],
    ["an array", ["glm"]],
  ])(
    "keeps the profile with no icon and warns for %s",
    (_label, icon) => {
      const result = resolve({ ...LOGIN, icon }, { ...TOKEN, icon });

      expect(result.profiles).toEqual([LOGIN, TOKEN]);
      for (const profile of result.profiles) {
        expect(profile).not.toHaveProperty("icon");
      }
      expect(result.warnings).toEqual([
        BAD_ICON_WARNING(1),
        BAD_ICON_WARNING(2),
      ]);
    },
  );

  it.each([
    ["a 100000-character string", "x".repeat(100_000)],
    ["a secret-looking string", "sk-test-not-a-real-secret"],
  ])("keeps %s out of the warning", (_label, icon) => {
    const result = resolve({ ...LOGIN, icon });

    expect(result.warnings).toEqual([BAD_ICON_WARNING(1)]);
    for (const warning of result.warnings) {
      expect(warning).not.toContain(icon);
      expect(warning.length).toBeLessThan(300);
    }
  });

  it("does not count the icon key as a login or a token key", () => {
    const result = resolve({ id: "x", displayName: "X", icon: "glm" });

    expect(result.profiles).toEqual([]);
    expect(result.warnings).toEqual([
      "Claude Code profile #1 is not valid (needs configDir (login profile) or authTokenFile with env (token profile)); skipping it.",
    ]);
  });

  it("still rejects an unknown field beside a valid icon", () => {
    const result = resolve({ ...LOGIN, icon: "glm", extra: true });

    expect(result.profiles).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("extra");
  });
});
