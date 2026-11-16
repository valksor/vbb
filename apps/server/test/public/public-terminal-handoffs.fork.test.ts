import {
  CALLER_THREAD_HEADER_NAME,
  CLI_REQUEST_HEADER_NAME,
} from "@bb/config/app-surface";
import { hostDaemonOnlineRpcResponseMessageSchema } from "@bb/host-daemon-contract";
import { describe, expect, it, vi } from "vitest";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

const command = {
  command: "printf '%s\\n' \"$HOME\"\necho done",
  language: "sh",
  cwd: "/tmp",
  reason: " input ",
};
const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});
const agent = (threadId: string) => ({
  [CLI_REQUEST_HEADER_NAME]: "1",
  [CALLER_THREAD_HEADER_NAME]: threadId,
});

describe("public terminal handoffs", () => {
  it.each(["app", "agent"] as const)(
    "binds %s create and inspection to the thread",
    async (surface) => {
      await withTestHarness(async ({ deps, app, hub }) => {
        const { host } = seedHostSession(deps);
        const { project } = seedProjectWithSource(deps, { hostId: host.id });
        const environment = seedEnvironment(deps, {
          hostId: host.id,
          projectId: project.id,
        });
        const thread = seedThread(deps, {
          projectId: project.id,
          environmentId: environment.id,
          status: "active",
        });
        seedTurnStarted(deps, { threadId: thread.id, turnId: "turn-handoff" });
        const headers = surface === "agent" ? agent(thread.id) : {};
        const created = await app.request(
          `/api/v1/threads/${thread.id}/terminal-handoffs`,
          json(command, headers),
        );
        expect(created.status).toBe(201);
        const handoff = await created.json();
        expect(handoff.payload).toMatchObject({
          ...command,
          hostId: host.id,
          environmentId: environment.id,
        });
        expect(handoff.payload.source === null).toBe(surface === "app");
        if (surface === "agent")
          expect(handoff.payload.source).toMatchObject({
            turnId: "turn-handoff",
            callId: expect.any(String),
          });
        const read = await app.request(
          `/api/v1/terminal-handoffs/${handoff.id}`,
          { headers },
        );
        expect(read.status).toBe(200);
        expect((await read.json()).payload.command).toBe(command.command);
        expect(
          (
            await app.request(`/api/v1/terminal-handoffs/${handoff.id}`, {
              headers: agent("different-thread"),
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await app.request(
              `/api/v1/threads/${thread.id}/terminal-handoffs`,
              json({ ...command, source: { callId: "fake" } }, headers),
            )
          ).status,
        ).toBe(400);
        expect(
          (
            await app.request(
              `/api/v1/threads/${thread.id}/terminal-handoffs`,
              json(command, agent("different-thread")),
            )
          ).status,
        ).toBe(403);
        const discovery = vi
          .spyOn(hub, "requestHostOnlineRpc")
          .mockImplementation(async ({ message }) =>
            hostDaemonOnlineRpcResponseMessageSchema.parse({
              type: "host-rpc.response",
              requestId: message.requestId,
              commandType: message.command.type,
              ok: true,
              result: { enabled: true, targets: [] },
            }),
          );
        expect(
          (
            await app.request(
              `/api/v1/terminal-handoffs/${handoff.id}/targets`,
              { headers: agent(thread.id) },
            )
          ).status,
        ).toBe(200);
        expect(
          (
            await app.request(
              `/api/v1/terminal-handoffs/${handoff.id}/targets`,
              { headers: agent("different-thread") },
            )
          ).status,
        ).toBe(403);
        discovery.mockRestore();
        const resolve = {
          kind: "terminal_command_outcome",
          outcome: "cancelled",
        };
        expect(
          (
            await app.request(
              `/api/v1/terminal-handoffs/${handoff.id}/launch`,
              json({}, agent(thread.id)),
            )
          ).status,
        ).toBe(403);
        expect(
          (
            await app.request(
              `/api/v1/terminal-handoffs/${handoff.id}/resolve`,
              json(resolve, agent(thread.id)),
            )
          ).status,
        ).toBe(403);
        const generic = await app.request(
          `/api/v1/threads/${thread.id}/interactions/${handoff.id}/resolve`,
          json({ decision: "deny" }, agent(thread.id)),
        );
        expect(generic.status).toBe(403);
        expect(await generic.json()).toMatchObject({
          code: "invalid_request",
          message: "Only the user can report the command outcome.",
        });
        if (surface === "app") {
          const rpc = vi
            .spyOn(hub, "requestHostOnlineRpc")
            .mockImplementation(async ({ message }) =>
              hostDaemonOnlineRpcResponseMessageSchema.parse({
                type: "host-rpc.response",
                requestId: message.requestId,
                commandType: message.command.type,
                ok: true,
                result:
                  message.command.type === "host.terminal_handoff.targets"
                    ? {
                        enabled: true,
                        targets: [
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
                      }
                    : { status: "acknowledged" },
              }),
            );
          const launch = await app.request(
            `/api/v1/terminal-handoffs/${handoff.id}/launch`,
            json({}),
          );
          expect(launch.status).toBe(200);
          expect((await launch.json()).status).toBe("pending");
          expect(
            (
              await app.request(
                `/api/v1/terminal-handoffs/${handoff.id}/resolve`,
                json(resolve),
              )
            ).status,
          ).toBe(200);
          rpc.mockRestore();
        }
      });
    },
  );
  it("rejects an agent request when no turn is active", async () => {
    await withTestHarness(async ({ deps, app }) => {
      const { host } = seedHostSession(deps);
      const { project } = seedProjectWithSource(deps, { hostId: host.id });
      const environment = seedEnvironment(deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const response = await app.request(
        `/api/v1/threads/${thread.id}/terminal-handoffs`,
        json(command, agent(thread.id)),
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        message: "This thread has no active turn for a terminal handoff.",
      });
    });
  });
});
