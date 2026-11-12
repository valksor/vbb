import { describe, expect, it } from "vitest";
import { rewriteBrandText } from "@bb/domain/brand-text";

const REWRITTEN: ReadonlyArray<readonly [string, string, string]> = [
  ["inline command", "Run `bb thread list` now.", "Run `vbb thread list` now."],
  ["inline placeholder", "Use `bb <command>`.", "Use `vbb <command>`."],
  ["fenced line", "```sh\nbb thread list\n```", "```sh\nvbb thread list\n```"],
  ["fenced shell prompt", "```\n$ bb status\n```", "```\n$ vbb status\n```"],
  [
    "indented fenced line",
    "```\n  bb plugin install x\n```",
    "```\n  vbb plugin install x\n```",
  ],
  [
    "unfenced core command line",
    "Usage:\n  bb thread list [--json]\nbb status --json",
    "Usage:\n  vbb thread list [--json]\nvbb status --json",
  ],
  [
    "line after a closed fence",
    "```\nx\n```\nbb thread list",
    "```\nx\n```\nvbb thread list",
  ],
  ["npx launch", "Run npx bb-app to start.", "Run npx @valksor/vbb to start."],
  [
    "npx package run",
    "npx -p bb-app@latest bb connect --code 1",
    "npx -p @valksor/vbb@latest vbb connect --code 1",
  ],
  ["launcher start", "Run `bb-app start`.", "Run `vbb start`."],
  ["launcher stop", "bb-app stop && bb-app start", "vbb stop && vbb start"],
  ["launcher config", "Use bb-app config set X 1", "Use vbb config set X 1"],
  ["launcher env", "bb-app env set X 1", "vbb env set X 1"],
  [
    "launcher client",
    "bb-app client run-command on",
    "vbb client run-command on",
  ],
  [
    "launcher host-daemon",
    "foreground `bb-app host-daemon`",
    "foreground `vbb host-daemon`",
  ],
  [
    "local bin link",
    "link at ~/.local/bin/bb today",
    "link at ~/.local/bin/vbb today",
  ],
];

const UNCHANGED: ReadonlyArray<readonly [string, string]> = [
  [
    "product name in prose",
    "The bb server runs threads. bb sent this message.",
  ],
  ["bare inline bb", "Use the `bb` CLI."],
  ["prose line outside a fence", "bb lists threads in a command."],
  [
    "unfenced line naming the product",
    "bb sent this message.\nbb connect address x",
  ],
  ["unfenced thread-list command name", "bb thread-list x"],
  ["fenced line that is not a command", "```\nbb Local starts\n```"],
  ["indented inline text", "Say run bb thread list."],
  ["URL", "See https://github.com/get-bb/bb/blob/main/README.md"],
  ["guide file name", "Edit `bb-guide-plugins.md` and bb-guide-*.md."],
  ["plugin SDK package", "Import @get-bb/plugin-sdk and bb-plugin-build."],
  ["env var names", "Set BB_CLI and BB_APP_URL."],
  ["unlisted launcher flag", "Start with bb-app --perf-diagnostics"],
  ["package dependency", "Depend on `bb-app@X` or bb-app-extra start."],
  ["path with bb-app", "dist/bb-app start"],
  ["longer local bin name", "~/.local/bin/bb-extra"],
  ["inline text after prefix", "`run bb thread list`"],
  ["mid-line command outside backticks", "Run bb thread list now."],
];

describe("rewriteBrandText", () => {
  it.each(REWRITTEN)("rewrites %s", (_name, input, expected) => {
    expect(rewriteBrandText(input)).toBe(expected);
  });

  it.each(UNCHANGED)("leaves %s unchanged", (_name, input) => {
    expect(rewriteBrandText(input)).toBe(input);
  });

  it("is idempotent", () => {
    const once = rewriteBrandText(
      "`bb thread list` and npx bb-app and\n```\nbb status\n```",
    );
    expect(rewriteBrandText(once)).toBe(once);
  });
});
