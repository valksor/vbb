import type {
  AccountInfo,
  SDKControlGetUsageResponse,
} from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  account: {} as AccountInfo,
  usage: {} as Pick<
    SDKControlGetUsageResponse,
    "rate_limits_available" | "rate_limits"
  >,
  probeEnvs: [] as NodeJS.ProcessEnv[],
  files: [] as string[],
}));

vi.mock("./initialization-probe.js", () => ({
  probeClaudeInitialization: (args: { env: NodeJS.ProcessEnv }) => {
    state.probeEnvs.push(args.env);
    return Promise.resolve({ account: state.account });
  },
  probeClaudeUsage: (args: { env: NodeJS.ProcessEnv }) => {
    state.probeEnvs.push(args.env);
    return Promise.resolve({ account: state.account, usage: state.usage });
  },
}));

vi.mock("node:fs/promises", () => ({
  default: {
    readFile: (file: string) => {
      state.files.push(file);
      return Promise.reject(new Error("not found"));
    },
  },
}));

vi.mock("@get-bb/plugin-sdk/provider-bridge", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@get-bb/plugin-sdk/provider-bridge")
  >()),
  experimental_resolveExecutablePath: () => Promise.resolve("/test/claude"),
  experimental_readCliVersion: () => Promise.resolve("2.1.0"),
}));

import {
  getClaudeProviderHealth,
  getClaudeProviderUsage,
} from "./provider-maintenance.js";

const profile = { kind: "login", configDir: "/profiles/work" } as const;

beforeEach(() => {
  state.account = {
    email: "work@example.com",
    subscriptionType: "Claude Max",
    apiProvider: "firstParty",
  };
  state.usage = { rate_limits_available: true, rate_limits: null };
  state.probeEnvs = [];
  state.files = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("profile-bound provider maintenance", () => {
  it("probes Claude Code with the profile config dir and its login command", async () => {
    const result = await getClaudeProviderHealth(process.env, profile);

    expect(result.supported && result.health).toMatchObject({
      status: "ready",
      accountEmail: "work@example.com",
      planLabel: "Max",
      loginCommand: "CLAUDE_CONFIG_DIR='/profiles/work' claude auth login",
    });
    expect(state.probeEnvs.map((env) => env.CLAUDE_CONFIG_DIR)).toEqual([
      "/profiles/work",
    ]);
  });

  it("strips host login secrets from the profile probe env", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "host-token");
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/profiles/default");

    await getClaudeProviderHealth(process.env, profile);
    await getClaudeProviderUsage(process.env, profile);

    expect(state.probeEnvs).toHaveLength(2);
    for (const env of state.probeEnvs) {
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(env.CLAUDE_CONFIG_DIR).toBe("/profiles/work");
    }
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("host-token");
    expect(process.env.CLAUDE_CONFIG_DIR).toBe("/profiles/default");
  });

  it("reads the account key from the profile config dir", async () => {
    state.usage = {
      rate_limits_available: true,
      rate_limits: { five_hour: null, seven_day: null },
    };

    await getClaudeProviderUsage(process.env, profile);

    expect(state.files).toEqual(["/profiles/work/.claude.json"]);
  });

  it("keeps the profile login command when the profile is signed out", async () => {
    state.account = { tokenSource: "none", apiProvider: "firstParty" };

    const health = await getClaudeProviderHealth(process.env, profile);

    expect(health.supported && health.health).toMatchObject({
      status: "unauthenticated",
      accountEmail: null,
      loginCommand: "CLAUDE_CONFIG_DIR='/profiles/work' claude auth login",
    });
  });

  it("keeps default behavior without a profile", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "host-token");

    const result = await getClaudeProviderHealth();

    expect(result.supported && result.health).toMatchObject({
      status: "ready",
      loginCommand: "claude auth login",
    });
    expect(state.probeEnvs[0]?.CLAUDE_CODE_OAUTH_TOKEN).toBe("host-token");
  });
});
