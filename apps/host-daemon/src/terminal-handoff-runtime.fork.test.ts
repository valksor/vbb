import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { OpenPathInTargetArgs } from "@bb/local-open-targets";
import { startLocalApiServer } from "./local-api.js";
import { createTerminalHandoffRuntime } from "./terminal-handoff-runtime.fork.js";
import {
  terminalHandoffLaunch,
  terminalHandoffTargets,
} from "./command-handlers/terminal-handoff.fork.js";

describe.each(["http", "rpc"] as const)(
  "terminal handoff %s admission",
  (transport) => {
    it.each([
      {
        config: { servers: {}, runCommandEnabled: true },
        targetId: "terminal",
        expected: "acknowledged",
      },
      {
        config: { servers: {}, runCommandEnabled: false },
        targetId: "terminal",
        expected: "run_command_disabled",
      },
      {
        config: { servers: {}, runCommandEnabled: "invalid" },
        targetId: "terminal",
        expected: "run_command_disabled",
      },
      {
        config: { servers: {}, runCommandEnabled: true },
        targetId: "editor",
        expected: "target_unavailable",
      },
      {
        config: { servers: {}, runCommandEnabled: true },
        targetId: "command-editor",
        expected: "target_unavailable",
      },
    ])("enforces $expected", async ({ config, targetId, expected }) => {
      const dataDir = await mkdtemp(path.join(tmpdir(), "bb-handoff-test-"));
      await writeFile(
        path.join(dataDir, "client.json"),
        JSON.stringify(config),
      );
      const launch = vi.fn(async (_args: OpenPathInTargetArgs) => undefined);
      const runtime = createTerminalHandoffRuntime({
        dataDir,
        openInTarget: launch,
        listWorkspaceOpenTargets: async () => [
          {
            id: "terminal",
            kind: "terminal",
            label: "Terminal",
            capabilities: {
              openDirectory: true,
              openFile: true,
              openFileAtLine: false,
              runCommand: true,
            },
          },
          {
            id: "editor",
            label: "Editor",
            capabilities: {
              openDirectory: true,
              openFile: true,
              openFileAtLine: true,
            },
          },
          {
            id: "command-editor",
            label: "Command Editor",
            kind: "editor",
            capabilities: {
              openDirectory: true,
              openFile: true,
              openFileAtLine: true,
              runCommand: true,
            },
          },
        ],
      });
      const server = await startLocalApiServer({
        dataDir,
        terminalHandoffRuntime: runtime,
        hostId: "host",
        localApiConfig: {
          bindHost: "localhost",
          port: 0,
          healthPath: "/health",
          healthValue: "ok",
        },
        serverUrl: "http://server.test",
        serverPort: 3334,
        getConnected: () => true,
      });
      const command = {
        type: "host.terminal_handoff.launch" as const,
        command: "printf '%s\\n' \"$HOME\"\necho 'done'",
        language: "sh" as const,
        cwd: "/tmp",
        targetId,
      };
      try {
        const targets = await terminalHandoffTargets(runtime);
        expect(targets.enabled).toBe(expected !== "run_command_disabled");
        const targetResponse = await fetch(
          `http://localhost:${server.port}/workspace-open-targets`,
        );
        const httpTargets = await targetResponse.json();
        expect(httpTargets.targets).toEqual(targets.targets);
        expect(targets.targets[0]?.capabilities.runCommand === true).toBe(
          targets.enabled,
        );
        let outcome: string;
        if (transport === "http") {
          const response = await fetch(
            `http://localhost:${server.port}/open-in-target`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                command: command.command,
                language: command.language,
                path: command.cwd,
                targetId,
                lineNumber: null,
              }),
            },
          );
          outcome = response.ok ? "acknowledged" : (await response.json()).code;
        } else {
          const result = await terminalHandoffLaunch(runtime, command);
          outcome =
            result.status === "acknowledged" ? result.status : result.code;
        }
        expect(outcome).toBe(expected);
        if (expected === "acknowledged")
          expect(launch.mock.calls[0]?.[0]).toMatchObject({
            command: command.command,
            language: "sh",
            path: "/tmp",
            targetId: "terminal",
          });
        else expect(launch).not.toHaveBeenCalled();
        const fileResponse = await fetch(
          `http://localhost:${server.port}/open-in-target`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              path: "/tmp/file",
              targetId: "editor",
              lineNumber: null,
            }),
          },
        );
        expect(fileResponse.ok).toBe(true);
      } finally {
        await server.close();
        await rm(dataDir, { recursive: true, force: true });
      }
    });
  },
);

it("reports known directory failures before the launcher starts a process", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "bb-handoff-path-"));
  const file = path.join(dataDir, "file");
  await writeFile(file, "data");
  const runtime = createTerminalHandoffRuntime({
    listWorkspaceOpenTargets: async () => [
      {
        id: "terminal",
        label: "Terminal",
        kind: "terminal",
        capabilities: {
          openDirectory: true,
          openFile: true,
          openFileAtLine: false,
          runCommand: true,
        },
      },
    ],
  });
  try {
    for (const [cwd, code] of [
      [path.join(dataDir, "missing"), "path_not_found"],
      [file, "path_not_openable"],
    ] as const) {
      await expect(
        terminalHandoffLaunch(runtime, {
          type: "host.terminal_handoff.launch",
          command: "echo ok",
          language: "sh",
          cwd,
          targetId: "terminal",
        }),
      ).resolves.toMatchObject({ status: "rejected", code });
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("propagates a launcher failure without classifying it as a rejection", async () => {
  const failure = new Error("launch failed");
  const openInTarget = vi.fn(async () => {
    throw failure;
  });
  const runtime = createTerminalHandoffRuntime({
    openInTarget,
    listWorkspaceOpenTargets: async () => [
      {
        id: "terminal",
        kind: "terminal",
        label: "Terminal",
        capabilities: {
          openDirectory: true,
          openFile: true,
          openFileAtLine: false,
          runCommand: true,
        },
      },
    ],
  });
  await expect(
    terminalHandoffLaunch(runtime, {
      type: "host.terminal_handoff.launch",
      command: "echo ok",
      language: "sh",
      cwd: "/tmp",
      targetId: "terminal",
    }),
  ).rejects.toBe(failure);
  expect(openInTarget).toHaveBeenCalledTimes(1);
});
