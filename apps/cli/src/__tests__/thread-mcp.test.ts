import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  collectLogLines,
  runCommand,
  setupCommandOutputTestEnvironment,
  stubServerApi,
  type CommandRegistrar,
} from "./helpers/command-output-harness.js";
import { registerThreadCommands } from "../commands/thread/index.js";
import { parseMcpArguments } from "../commands/thread/mcp.js";

describe("thread MCP commands", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerThreadCommands(program, () => "http://server");

  it("preserves values after the first equals sign, including whitespace and empty values", () => {
    const argumentsByName = parseMcpArguments([
      "query=a=b=c",
      "optional=",
      "spaced= value = x ",
      "__proto__=literal",
    ]);

    expect(Object.getPrototypeOf(argumentsByName)).toBeNull();
    expect(argumentsByName).toMatchObject({
      optional: "",
      query: "a=b=c",
      spaced: " value = x ",
    });
    expect(argumentsByName["__proto__"]).toBe("literal");
  });

  it("rejects malformed and duplicate argument names", () => {
    expect(() => parseMcpArguments(["missing"])).toThrow(
      "Invalid argument 'missing'. Use name=value.",
    );
    expect(() => parseMcpArguments(["name=one", "name=two"])).toThrow(
      "Argument 'name' was provided more than once.",
    );
  });

  it("returns the challenged MCP session ID from thread commands JSON", async () => {
    const headState = vi.fn(async () => ({
      activePromptMode: null,
      contextWindowUsage: null,
      extensionStates: {},
      mcp: {
        authorizations: [
          {
            expiresAt: 1_800_000_000_000,
            id: "auth-1",
            serverName: "remote",
            sessionId: "mcp-session-1",
            state: "required",
          },
        ],
        error: null,
        prompts: [],
        sessionId: "mcp-session-1",
      },
      modelFallback: null,
      pendingTodos: null,
      providerCommands: null,
      sessionOptions: null,
    }));
    stubServerApi({ "v1.threads.:id.head-state.$get": headState });

    await runCommand(["thread", "commands", "thread-1", "--json"], register);

    expect(headState).toHaveBeenCalledWith({ param: { id: "thread-1" } });
    expect(
      JSON.parse(collectLogLines(vi.mocked(console.log)).join("\n")),
    ).toEqual({
      commands: null,
      mcpError: null,
      mcpPrompts: [],
      mcpSessionId: "mcp-session-1",
    });
  });

  it("uses resource template arguments without sending a message", async () => {
    const snapshot = {
      kind: "resource",
      origin: {
        configSnapshotId: "config-1",
        hostId: "host-1",
        serverName: "remote",
      },
      requestedUri: "example://a=b",
      result: { contents: [] },
      version: 1,
    };
    const read = vi.fn(async () => snapshot);
    const send = vi.fn();
    stubServerApi({
      "v1.threads.:id.mcp.resources.read.$post": read,
      "v1.threads.:id.send.$post": send,
    });

    await runCommand(
      [
        "thread",
        "mcp",
        "resources",
        "read",
        "remote",
        "thread-1",
        "--session",
        "session-1",
        "--template",
        "example://{name}",
        "--arg",
        "name=a=b",
        "--json",
      ],
      register,
    );

    expect(read).toHaveBeenCalledWith({
      json: {
        serverName: "remote",
        sessionId: "session-1",
        uriTemplate: "example://{name}",
        variables: { name: "a=b" },
      },
      param: { id: "thread-1" },
    });
    expect(send).not.toHaveBeenCalled();
    expect(
      JSON.parse(collectLogLines(vi.mocked(console.log)).join("\n")),
    ).toEqual(snapshot);
  });

  it("requires exactly one resource selector", async () => {
    await expect(
      runCommand(
        [
          "thread",
          "mcp",
          "resources",
          "read",
          "remote",
          "thread-1",
          "--session",
          "session-1",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(collectLogLines(vi.mocked(console.error))).toContain(
      "Error: Use exactly one of --uri or --template.",
    );
  });

  it("rejects resource arguments with a concrete URI", async () => {
    await expect(
      runCommand(
        [
          "thread",
          "mcp",
          "resources",
          "read",
          "remote",
          "thread-1",
          "--session",
          "session-1",
          "--uri",
          "example://resource",
          "--arg",
          "ignored=value",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(collectLogLines(vi.mocked(console.error))).toContain(
      "Error: Use --arg only with --template.",
    );
  });

  it("resolves a prompt snapshot without sending a message", async () => {
    const snapshot = {
      kind: "prompt",
      origin: {
        configSnapshotId: "config-1",
        hostId: "host-1",
        serverName: "remote",
      },
      result: { messages: [] },
      version: 1,
    };
    const resolve = vi.fn(async () => snapshot);
    const send = vi.fn();
    stubServerApi({
      "v1.threads.:id.mcp.prompts.resolve.$post": resolve,
      "v1.threads.:id.send.$post": send,
    });

    await runCommand(
      [
        "thread",
        "mcp",
        "prompts",
        "resolve",
        "remote",
        "summarize",
        "thread-1",
        "--session",
        "session-1",
        "--arg",
        "optional=",
        "--json",
      ],
      register,
    );

    expect(resolve).toHaveBeenCalledWith({
      json: {
        arguments: { optional: "" },
        name: "summarize",
        serverName: "remote",
        sessionId: "session-1",
      },
      param: { id: "thread-1" },
    });
    expect(send).not.toHaveBeenCalled();
    expect(
      JSON.parse(collectLogLines(vi.mocked(console.log)).join("\n")),
    ).toEqual(snapshot);
  });

  it("rejects malformed marked context snapshots before upload or send", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-mcp-context-"));
    try {
      const path = join(directory, "context.json");
      await writeFile(path, "not JSON");
      const get = vi.fn(async () => ({ projectId: "project-1" }));
      const send = vi.fn();
      stubServerApi({
        "v1.threads.:id.$get": get,
        "v1.threads.:id.send.$post": send,
      });

      await expect(
        runCommand(
          [
            "thread",
            "tell",
            "thread-1",
            "Use this context",
            "--mcp-context",
            path,
          ],
          register,
        ),
      ).rejects.toThrow("process.exit:1");

      expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(collectLogLines(vi.mocked(console.error))).toContain(
        "Error: The MCP context attachment is invalid.",
      );
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("uploads plain and marked inputs from the same path before explicitly sending them", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-mcp-context-"));
    try {
      const path = join(directory, "context.json");
      await writeFile(
        path,
        JSON.stringify({
          kind: "resource",
          origin: {
            configSnapshotId: "config-1",
            hostId: "host-1",
            serverName: "remote",
          },
          requestedUri: "example://resource",
          result: {
            contents: [{ text: "selected context", uri: "example://resource" }],
          },
          version: 1,
        }),
      );
      const get = vi.fn(async () => ({ projectId: "project-1" }));
      const send = vi.fn(async () => ({ delivery: "sent" }));
      stubServerApi({
        "v1.threads.:id.$get": get,
        "v1.threads.:id.send.$post": send,
      });
      vi.mocked(globalThis.fetch).mockImplementation(async (_input, init) => {
        const body = init?.body;
        if (!(body instanceof FormData)) throw new Error("Missing upload body");
        const file = body.get("file");
        if (!(file instanceof File)) throw new Error("Missing uploaded file");
        const mcpContext = file.type === "application/vnd.bb.mcp-context+json";
        return new Response(
          JSON.stringify({
            mimeType: file.type,
            name: "context.json",
            path: mcpContext ? "attachment-token" : "plain-token",
            sizeBytes: 1,
            type: "localFile",
          }),
          { headers: { "content-type": "application/json" } },
        );
      });

      await runCommand(
        [
          "thread",
          "tell",
          "thread-1",
          "Use this context",
          "--file",
          path,
          "--mcp-context",
          path,
        ],
        register,
      );

      const bodies = vi
        .mocked(globalThis.fetch)
        .mock.calls.map((call) => call[1]?.body);
      expect(bodies).toHaveLength(2);
      const markedBody = bodies.find((body) => {
        if (!(body instanceof FormData)) return false;
        const file = body.get("file");
        return (
          file instanceof File &&
          file.type === "application/vnd.bb.mcp-context+json"
        );
      });
      if (!(markedBody instanceof FormData))
        throw new Error("Missing upload body");
      const markedFile = markedBody.get("file");
      if (!(markedFile instanceof File))
        throw new Error("Missing uploaded file");
      expect(markedFile.type).toBe("application/vnd.bb.mcp-context+json");
      const plainBody = bodies.find((body) => body !== markedBody);
      if (!(plainBody instanceof FormData))
        throw new Error("Missing upload body");
      const plainFile = plainBody.get("file");
      if (!(plainFile instanceof File))
        throw new Error("Missing uploaded file");
      expect(plainFile.type).not.toBe("application/vnd.bb.mcp-context+json");
      expect(send).toHaveBeenCalledWith({
        json: expect.objectContaining({
          input: [
            { mentions: [], text: "Use this context", type: "text" },
            { path: "plain-token", type: "localFile" },
            {
              experimental_mcpContext: true,
              path: "attachment-token",
              type: "localFile",
            },
          ],
        }),
        param: { id: "thread-1" },
      });
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("cancels authorization and disconnects without sending a message", async () => {
    const finish = vi.fn(async () => ({ state: "cancelled" }));
    const disconnect = vi.fn(async () => ({ ok: true as const }));
    const send = vi.fn();
    stubServerApi({
      "v1.threads.:id.mcp.auth.disconnect.$post": disconnect,
      "v1.threads.:id.mcp.auth.finish.$post": finish,
      "v1.threads.:id.send.$post": send,
    });

    await runCommand(
      ["thread", "mcp", "auth", "finish", "attempt-1", "thread-1", "--cancel"],
      register,
    );
    await runCommand(
      [
        "thread",
        "mcp",
        "auth",
        "disconnect",
        "remote",
        "thread-1",
        "--session",
        "session-1",
      ],
      register,
    );

    expect(finish).toHaveBeenCalledWith({
      json: { attemptId: "attempt-1", outcome: "cancelled" },
      param: { id: "thread-1" },
    });
    expect(disconnect).toHaveBeenCalledWith({
      json: { serverName: "remote", sessionId: "session-1" },
      param: { id: "thread-1" },
    });
    expect(send).not.toHaveBeenCalled();
    expect(collectLogLines(vi.mocked(console.log))).toEqual([
      "Sign-in was cancelled.",
      "Disconnected from remote.",
    ]);
  });

  it("reads an authorization callback from stdin without echoing it", async () => {
    const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const asyncIterator = vi
      .spyOn(process.stdin, Symbol.asyncIterator)
      .mockImplementation(async function* () {
        yield "https://bb.test/callback?code=secret\n";
      });
    try {
      Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: false,
      });
      const finish = vi.fn(async () => ({ state: "authorized" }));
      stubServerApi({ "v1.threads.:id.mcp.auth.finish.$post": finish });

      await runCommand(
        [
          "thread",
          "mcp",
          "auth",
          "finish",
          "attempt-1",
          "thread-1",
          "--callback-file",
          "-",
        ],
        register,
      );

      expect(finish).toHaveBeenCalledWith({
        json: {
          attemptId: "attempt-1",
          callbackUrl: "https://bb.test/callback?code=secret",
          outcome: "callback",
        },
        param: { id: "thread-1" },
      });
      expect(collectLogLines(vi.mocked(console.log))).toEqual([
        "MCP authorization completed.",
      ]);
    } finally {
      asyncIterator.mockRestore();
      if (stdinTty === undefined)
        Reflect.deleteProperty(process.stdin, "isTTY");
      else Object.defineProperty(process.stdin, "isTTY", stdinTty);
    }
  });
});
