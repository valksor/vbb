import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CanUseTool,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { JsonValue } from "@get-bb/plugin-sdk/provider-bridge";

const { forkClaudeSessionMock, queryMock, contextQueryMock } = vi.hoisted(
  () => ({
    forkClaudeSessionMock: vi.fn(),
    queryMock: vi.fn(),
    contextQueryMock: vi.fn(),
  }),
);

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: (args: {
    options?: { persistSession?: boolean; forkSession?: boolean };
  }) =>
    args.options?.persistSession === false && args.options.forkSession === true
      ? contextQueryMock(args)
      : queryMock(args),
  createSdkMcpServer: vi.fn(() => ({})),
  tool: vi.fn((_name, _desc, _schema, handler) => handler),
}));

vi.mock("../session-fork.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-fork.js")>()),
  forkClaudeSession: forkClaudeSessionMock,
}));

import { handleLine } from "../bridge.js";
import { buildSessionOptions } from "../session-options.js";
import type { ClaudePermissionMode } from "../../interactive-contract.js";
import {
  experimental_assembleCapturedThreadEvents as assembleCapturedThreadEvents,
  experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness,
} from "@get-bb/plugin-sdk/provider-bridge/testing";

type BridgeSessionOptions = ReturnType<typeof buildSessionOptions>;

type BridgeSessionHooks = NonNullable<BridgeSessionOptions["hooks"]>;

type BridgeJsonRpcTestHarness = ReturnType<
  typeof createBridgeJsonRpcTestHarness
>;

type SdkResultUsage = Extract<SDKMessage, { type: "result" }>["usage"];

function createResultUsage(): SdkResultUsage {
  return {
    cache_creation: {
      ephemeral_1h_input_tokens: 0,
      ephemeral_5m_input_tokens: 0,
    },
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    inference_geo: "",
    input_tokens: 0,
    iterations: [],
    output_tokens: 0,
    server_tool_use: {
      web_fetch_requests: 0,
      web_search_requests: 0,
    },
    service_tier: "standard",
    speed: "standard",
  };
}

interface AssistantToolUseMessageArgs {
  parentToolUseId: string | null;
  toolInput: Record<string, unknown>;
  toolName: string;
  toolUseId: string;
}

interface ControlledClaudeQuery {
  mcpServerStatus: ReturnType<typeof vi.fn>;
  getContextUsage: ReturnType<typeof vi.fn>;
  applyFlagSettings: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  emit(message: SDKMessage): void;
  fail(error: Error): void;
  finish(): void;
  initializationResult: ReturnType<typeof vi.fn>;
  interrupt: ReturnType<typeof vi.fn>;
  stopTask: ReturnType<typeof vi.fn>;
  setModel: ReturnType<typeof vi.fn>;
  setPermissionMode: ReturnType<typeof vi.fn>;
  supportedCommands: ReturnType<typeof vi.fn>;
  [Symbol.asyncIterator](): AsyncIterator<SDKMessage>;
}

interface ClaudeQueryCallOptions {
  allowDangerouslySkipPermissions?: boolean;
  mcpServers?: BridgeSessionOptions["mcpServers"];
  canUseTool?: CanUseTool;
  env?: Record<string, string | undefined>;
  extraArgs?: Record<string, string | null>;
  hooks?: BridgeSessionHooks;
  model?: string;
  permissionMode?: ClaudePermissionMode;
  resume?: string;
  sandbox?: BridgeSessionOptions["sandbox"];
  settings?: BridgeSessionOptions["settings"];
  sessionId?: string;
  disallowedTools?: string[];
  settingSources?: string[];
  stderr?: (data: string) => void;
}

interface ClaudeQueryCall {
  options: ClaudeQueryCallOptions;
  prompt: AsyncIterable<SDKUserMessage>;
}

interface ControlledClaudeQueryMessageResult {
  result: IteratorResult<SDKMessage>;
  type: "result";
}

interface ControlledClaudeQueryErrorResult {
  error: Error;
  type: "error";
}

type ControlledClaudeQueryResult =
  | ControlledClaudeQueryMessageResult
  | ControlledClaudeQueryErrorResult;

const tempDirs: string[] = [];

interface StartBridgeThreadArgs {
  bridge: BridgeJsonRpcTestHarness;
  threadId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isClaudeQueryCall(value: unknown): value is ClaudeQueryCall {
  if (!isRecord(value) || !isRecord(value.options)) {
    return false;
  }
  const { prompt } = value;
  if (
    prompt === null ||
    typeof prompt !== "object" ||
    !(Symbol.asyncIterator in prompt)
  ) {
    return false;
  }
  return (
    value.options.canUseTool === undefined ||
    typeof value.options.canUseTool === "function"
  );
}

function getLatestQueryCall(): ClaudeQueryCall {
  const latestCall = queryMock.mock.calls.at(-1)?.[0];
  if (!isClaudeQueryCall(latestCall)) {
    throw new Error("Expected Claude SDK query options");
  }
  return latestCall;
}

function createControlledClaudeQuery(): ControlledClaudeQuery {
  let finishNext: ((result: IteratorResult<SDKMessage>) => void) | undefined;
  let failNext: ((error: Error) => void) | undefined;
  const pendingResults: ControlledClaudeQueryResult[] = [];
  function pushResult(result: IteratorResult<SDKMessage>): void {
    if (finishNext) {
      const resolve = finishNext;
      finishNext = undefined;
      failNext = undefined;
      resolve(result);
      return;
    }
    pendingResults.push({ type: "result", result });
  }
  function pushError(error: Error): void {
    if (failNext) {
      const reject = failNext;
      finishNext = undefined;
      failNext = undefined;
      reject(error);
      return;
    }
    pendingResults.push({ type: "error", error });
  }
  const iterator: AsyncIterator<SDKMessage> = {
    next: () => {
      const pending = pendingResults.shift();
      if (pending?.type === "result") return Promise.resolve(pending.result);
      if (pending?.type === "error") return Promise.reject(pending.error);
      return new Promise<IteratorResult<SDKMessage>>((resolve, reject) => {
        finishNext = resolve;
        failNext = reject;
      });
    },
    return: async () => {
      finishNext = undefined;
      failNext = undefined;
      return { value: undefined, done: true };
    },
  };
  return {
    applyFlagSettings: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(() => {
      pushResult({ value: undefined, done: true });
    }),
    emit(message: SDKMessage): void {
      pushResult({ value: message, done: false });
    },
    fail(error: Error): void {
      pushError(error);
    },
    finish() {
      pushResult({ value: undefined, done: true });
    },
    mcpServerStatus: vi
      .fn()
      .mockResolvedValue([{ name: "bb-bridge", status: "connected" }]),
    getContextUsage: vi.fn().mockResolvedValue(null),
    initializationResult: vi.fn(),
    interrupt: vi.fn().mockResolvedValue(undefined),
    stopTask: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue(undefined),
    setPermissionMode: vi.fn().mockResolvedValue(undefined),
    supportedCommands: vi.fn().mockResolvedValue([]),
    [Symbol.asyncIterator]() {
      return iterator;
    },
  };
}

async function readNextPrompt(call: ClaudeQueryCall): Promise<SDKUserMessage> {
  const result = await call.prompt[Symbol.asyncIterator]().next();
  if (result.done) {
    throw new Error("Expected Claude prompt input");
  }
  return result.value;
}

function createAssistantToolUseMessage(
  args: AssistantToolUseMessageArgs,
): SDKMessage {
  return {
    type: "assistant",
    message: {
      id: `message-${args.toolUseId}`,
      type: "message",
      role: "assistant",
      container: null,
      content: [
        {
          type: "tool_use",
          id: args.toolUseId,
          name: args.toolName,
          input: args.toolInput,
        },
      ],
      context_management: null,
      model: "claude-sonnet-5",
      stop_details: null,
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: createResultUsage(),
    },
    parent_tool_use_id: args.parentToolUseId,
    uuid: `00000000-0000-4000-8000-${args.toolUseId}`,
    session_id: "session-1",
  };
}

function canonicalOptions(args?: {
  permissionEscalation?: "ask" | "deny";
  providerOptions?: Record<string, JsonValue>;
}): Record<string, JsonValue> {
  return {
    permissionMode: "accept-edits",
    permissionScope: "workspace",
    approvalReviewer: "user",
    permissionEscalation: args?.permissionEscalation ?? "ask",
    instructions: "test",
    providerOptions: {
      workflowsEnabled: false,
      ...args?.providerOptions,
    },
  };
}

function canonicalTurnParams(args: {
  threadId: string;
  providerThreadId?: string;
  expectedTurnId?: string;
  input: JsonValue[];
  permissionEscalation?: "ask" | "deny";
  providerOptions?: Record<string, JsonValue>;
}): Record<string, JsonValue> {
  return {
    threadId: args.threadId,
    providerThreadId: args.providerThreadId ?? args.threadId,
    ...(args.expectedTurnId !== undefined
      ? { expectedTurnId: args.expectedTurnId }
      : {}),
    clientRequestId: "creq_abcdefghjk",
    input: args.input,
    options: canonicalOptions(args),
  };
}

async function startBridgeThread(args: StartBridgeThreadArgs): Promise<void> {
  args.bridge.sendRequest(1, "thread/start", {
    cwd: "/tmp/worktree",
    instructionMode: "append",
    options: canonicalOptions({}),
    threadId: args.threadId,
  });
  await args.bridge.waitForResponse(1);
}

describe("bridge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    contextQueryMock.mockImplementation(() => createControlledClaudeQuery());
    forkClaudeSessionMock.mockResolvedValue({ sessionId: "forked-session-1" });
    queryMock.mockReturnValue({
      initializationResult: vi.fn().mockResolvedValue({
        account: {},
        models: [
          {
            value: "default",
            displayName: "Default (recommended)",
            description:
              "Opus 4.8 with 1M context [NEW] · Most capable for complex work",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
          },
          {
            value: "claude-haiku-4-5",
            displayName: "Haiku",
            description: "Haiku 4.5",
          },
          {
            value: "claude-sonnet-4-6",
            displayName: "Sonnet",
            description: "Sonnet 4.6 · Best for everyday tasks",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high"],
          },
          {
            value: "claude-sonnet-4-6[1m]",
            displayName: "Sonnet (1M context)",
            description: "Sonnet 4.6 with 1M context · Billed as extra usage",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high"],
          },
        ],
      }),
      close: vi.fn(),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const tempDir of tempDirs.splice(0)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("stops a live background child after a provider failure", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const query = createControlledClaudeQuery();
    queryMock.mockReturnValue(query);
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        stdio: "ignore",
      },
    );
    const exited = once(child, "exit");
    const threadId = "thread-failed-background";
    const toolUseId = "000000000093";
    try {
      await once(child, "spawn");
      query.stopTask.mockImplementation(async (taskId: string) => {
        if (taskId !== "bchild") throw new Error("Unexpected task ID");
        child.kill();
        await exited;
        query.emit({
          type: "system",
          subtype: "task_notification",
          task_id: taskId,
          tool_use_id: toolUseId,
          status: "stopped",
          output_file: "",
          summary: "stopped",
          uuid: "00000000-0000-4000-8000-000000000095",
          session_id: "session-1",
        });
      });
      query.interrupt.mockImplementation(async () => query.finish());
      await startBridgeThread({ bridge, threadId });
      bridge.sendRequest(
        2,
        "turn/start",
        canonicalTurnParams({
          threadId,
          input: [{ type: "text", text: "run" }],
        }),
      );
      await readNextPrompt(getLatestQueryCall());
      await bridge.waitForResponse(2);
      query.emit(
        createAssistantToolUseMessage({
          parentToolUseId: null,
          toolInput: { command: "long-running child", run_in_background: true },
          toolName: "Bash",
          toolUseId,
        }),
      );
      query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "bchild",
        tool_use_id: toolUseId,
        description: "Child",
        task_type: "local_bash",
        is_backgrounded: true,
        uuid: "00000000-0000-4000-8000-000000000094",
        session_id: "session-1",
      });
      query.emit({
        type: "result",
        subtype: "error_during_execution",
        duration_ms: 0,
        duration_api_ms: 0,
        is_error: true,
        num_turns: 0,
        stop_reason: null,
        total_cost_usd: 0,
        usage: createResultUsage(),
        modelUsage: {},
        permission_denials: [],
        errors: ["provider failure"],
        uuid: "00000000-0000-4000-8000-000000000096",
        session_id: "session-1",
      });
      await bridge.flushWork();
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
      bridge.sendRequest(3, "thread/stop", {
        threadId,
        providerThreadId: threadId,
        intent: "interrupt",
        activeTurnId: null,
      });
      await bridge.waitForResponse(3);
      await vi.waitFor(() => expect(child.signalCode).toBe("SIGTERM"));
      expect(
        assembleCapturedThreadEvents(bridge.messages, "claude-code").flatMap(
          (event) =>
            event.type === "item/backgroundTask/completed" ? [event.item] : [],
        ),
      ).toEqual([
        expect.objectContaining({
          familyId: "bchild",
          taskStatus: "stopped",
          summary: "stopped",
        }),
      ]);
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await exited;
      query.finish();
      bridge.restore();
    }
  });

  it("ignores stale task events after an ID is reused", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const query = createControlledClaudeQuery();
    queryMock.mockReturnValue(query);
    const threadId = "thread-reused-task";
    const base = {
      type: "system" as const,
      task_id: "breused",
      session_id: "session-1",
      uuid: "00000000-0000-4000-8000-000000000098" as const,
    };
    try {
      await startBridgeThread({ bridge, threadId });
      query.emit({
        ...base,
        subtype: "task_started" as const,
        run_id: "01",
        description: "first",
        task_type: "local_bash",
      });
      query.emit({
        ...base,
        subtype: "task_notification" as const,
        run_id: "01",
        status: "completed" as const,
        output_file: "",
        summary: "first done",
      });
      query.emit({
        ...base,
        subtype: "task_started" as const,
        run_id: "02",
        description: "second",
        task_type: "local_bash",
      });
      query.emit({
        ...base,
        subtype: "task_notification" as const,
        run_id: "01",
        status: "completed" as const,
        output_file: "",
        summary: "late",
      });
      query.emit({
        ...base,
        subtype: "task_progress" as const,
        run_id: "02",
        description: "second",
        usage: { total_tokens: 0, tool_uses: 0, duration_ms: 0 },
      });
      query.emit({
        ...base,
        task_id: "bdone",
        subtype: "task_started" as const,
        run_id: "01",
        description: "finished",
        task_type: "local_agent",
      });
      query.emit({
        ...base,
        task_id: "bdone",
        subtype: "task_notification" as const,
        run_id: "01",
        status: "completed" as const,
        output_file: "",
        summary: "finished",
      });
      query.emit({
        ...base,
        task_id: "bdone",
        subtype: "task_progress" as const,
        run_id: "01",
        description: "late progress",
        usage: { total_tokens: 0, tool_uses: 0, duration_ms: 0 },
      });
      await bridge.flushWork();
      query.stopTask.mockImplementation(async () => {
        query.emit({
          ...base,
          subtype: "task_updated" as const,
          run_id: "02",
          patch: { status: "completed" as const },
        });
        query.emit({
          ...base,
          subtype: "task_notification" as const,
          run_id: "02",
          status: "completed" as const,
          output_file: "",
          summary: "second done",
        });
      });
      query.interrupt.mockImplementation(async () => query.finish());
      bridge.sendRequest(2, "thread/stop", {
        threadId,
        providerThreadId: threadId,
        intent: "interrupt",
        activeTurnId: null,
      });
      expect((await bridge.waitForResponse(2)).error).toBeUndefined();
      expect(query.stopTask).toHaveBeenCalledExactlyOnceWith("breused");
      expect(
        assembleCapturedThreadEvents(bridge.messages, "claude-code").flatMap(
          (event) =>
            event.type === "item/backgroundTask/completed"
              ? [event.item.summary]
              : [],
        ),
      ).toEqual(["first done", "finished", "second done"]);
      expect(
        assembleCapturedThreadEvents(bridge.messages, "claude-code").some(
          (event) =>
            event.type === "item/backgroundTask/progress" &&
            event.item.familyId === "breused" &&
            event.item.taskStatus === "completed",
        ),
      ).toBe(true);
    } finally {
      query.finish();
      bridge.restore();
    }
  });

  it("keeps an unconfirmed task stop failed on retry", async () => {
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const query = createControlledClaudeQuery();
    queryMock.mockReturnValue(query);
    query.stopTask.mockRejectedValue(new Error("transport closed"));
    const threadId = "thread-unconfirmed-task";
    try {
      await startBridgeThread({ bridge, threadId });
      query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "bagent",
        description: "Agent",
        task_type: "local_agent",
        uuid: "00000000-0000-4000-8000-000000000097",
        session_id: "session-1",
      });
      await bridge.flushWork();
      const params = {
        threadId,
        providerThreadId: threadId,
        intent: "interrupt",
        activeTurnId: null,
      };
      bridge.sendRequest(2, "thread/stop", params);
      expect((await bridge.waitForResponse(2)).error).toMatchObject({
        message: "Claude SDK closed before task cleanup was confirmed",
      });
      bridge.sendRequest(3, "thread/stop", params);
      expect((await bridge.waitForResponse(3)).error).toMatchObject({
        message: "Claude SDK closed before task cleanup was confirmed",
      });
      expect(query.stopTask).toHaveBeenCalledWith("bagent");
    } finally {
      query.finish();
      bridge.restore();
    }
  });

  it("streams a running foreground Bash task's output file until its tool result arrives", async () => {
    const claudeTmp = mkdtempSync(join(tmpdir(), "bb-claude-tmp-"));
    tempDirs.push(claudeTmp);
    vi.stubEnv("CLAUDE_CODE_TMPDIR", claudeTmp);
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const queries: ControlledClaudeQuery[] = [];
    queryMock.mockImplementation(() => {
      const query = createControlledClaudeQuery();
      queries.push(query);
      return query;
    });
    const threadId = "thread-bash-follow";
    const toolUseId = "000000000077";
    try {
      await startBridgeThread({ bridge, threadId });
      bridge.sendRequest(
        2,
        "turn/start",
        canonicalTurnParams({
          threadId,
          providerThreadId: threadId,
          input: [{ type: "text", text: "count" }],
        }),
      );
      await readNextPrompt(getLatestQueryCall());
      await bridge.waitForResponse(2);
      queries[0].emit(
        createAssistantToolUseMessage({
          parentToolUseId: null,
          toolInput: { command: "./count.sh" },
          toolName: "Bash",
          toolUseId,
        }),
      );
      const tasksDir = join(
        claudeTmp,
        `claude-${process.getuid?.() ?? 0}`,
        "-tmp-worktree",
        "session-1",
        "tasks",
      );
      mkdirSync(tasksDir, { recursive: true });
      writeFileSync(join(tasksDir, "bcount.output"), "tick 1\n");
      queries[0].emit({
        type: "system",
        subtype: "task_started",
        task_id: "bcount",
        tool_use_id: toolUseId,
        description: "Count",
        task_type: "local_bash",
        is_backgrounded: false,
        uuid: "00000000-0000-4000-8000-000000000078",
        session_id: "session-1",
      });
      const streamedOutput = () =>
        assembleCapturedThreadEvents(bridge.messages, "claude-code")
          .flatMap((event) =>
            event.type === "item/commandExecution/outputDelta"
              ? [event.delta]
              : [],
          )
          .join("");
      await vi.waitFor(() => expect(streamedOutput()).toBe("tick 1\n"));

      queries[0].emit({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolUseId,
              content: "tick 1\ntick 2\n",
            },
          ],
        },
        parent_tool_use_id: null,
        uuid: "00000000-0000-4000-8000-000000000079",
        session_id: "session-1",
      });
      writeFileSync(join(tasksDir, "bcount.output"), "tick 1\ntick 2\n");
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(streamedOutput()).toBe("tick 1\n");
    } finally {
      vi.unstubAllEnvs();
      queries[0]?.finish();
    }
  });
  it("records the command and output file on a backgrounded bash task item", async () => {
    const claudeTmp = mkdtempSync(join(tmpdir(), "bb-claude-tmp-"));
    tempDirs.push(claudeTmp);
    vi.stubEnv("CLAUDE_CODE_TMPDIR", claudeTmp);
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const queries: ControlledClaudeQuery[] = [];
    queryMock.mockImplementation(() => {
      const query = createControlledClaudeQuery();
      queries.push(query);
      return query;
    });
    const threadId = "thread-bash-bg";
    const toolUseId = "000000000088";
    try {
      await startBridgeThread({ bridge, threadId });
      bridge.sendRequest(
        2,
        "turn/start",
        canonicalTurnParams({
          threadId,
          providerThreadId: threadId,
          input: [{ type: "text", text: "build" }],
        }),
      );
      await readNextPrompt(getLatestQueryCall());
      await bridge.waitForResponse(2);
      queries[0].emit(
        createAssistantToolUseMessage({
          parentToolUseId: null,
          toolInput: { command: "pnpm build", run_in_background: true },
          toolName: "Bash",
          toolUseId,
        }),
      );
      const tasksDir = join(
        claudeTmp,
        `claude-${process.getuid?.() ?? 0}`,
        "-tmp-worktree",
        "session-1",
        "tasks",
      );
      mkdirSync(tasksDir, { recursive: true });
      const outputFile = join(tasksDir, "bbuild.output");
      writeFileSync(outputFile, "");
      queries[0].emit({
        type: "system",
        subtype: "task_started",
        task_id: "bbuild",
        tool_use_id: toolUseId,
        description: "Build",
        task_type: "local_bash",
        is_backgrounded: true,
        uuid: "00000000-0000-4000-8000-000000000089",
        session_id: "session-1",
      });
      const taskItems = () =>
        assembleCapturedThreadEvents(bridge.messages, "claude-code").flatMap(
          (event) =>
            event.type === "item/backgroundTask/progress" ? [event.item] : [],
        );
      await vi.waitFor(() =>
        expect(taskItems()).toEqual([
          expect.objectContaining({ command: "pnpm build", outputFile }),
        ]),
      );
    } finally {
      vi.unstubAllEnvs();
      queries[0]?.finish();
    }
  });

  it("carries the output file on the close delta of a command that ends before the async lookup resolves", async () => {
    const claudeTmp = mkdtempSync(join(tmpdir(), "bb-claude-tmp-"));
    tempDirs.push(claudeTmp);
    vi.stubEnv("CLAUDE_CODE_TMPDIR", claudeTmp);
    const bridge = createBridgeJsonRpcTestHarness(handleLine);
    const queries: ControlledClaudeQuery[] = [];
    queryMock.mockImplementation(() => {
      const query = createControlledClaudeQuery();
      queries.push(query);
      return query;
    });
    const threadId = "thread-bash-fast";
    const toolUseId = "000000000090";
    try {
      await startBridgeThread({ bridge, threadId });
      bridge.sendRequest(
        2,
        "turn/start",
        canonicalTurnParams({
          threadId,
          providerThreadId: threadId,
          input: [{ type: "text", text: "quick" }],
        }),
      );
      await readNextPrompt(getLatestQueryCall());
      await bridge.waitForResponse(2);
      queries[0].emit(
        createAssistantToolUseMessage({
          parentToolUseId: null,
          toolInput: { command: "echo hi", run_in_background: true },
          toolName: "Bash",
          toolUseId,
        }),
      );
      const tasksDir = join(
        claudeTmp,
        `claude-${process.getuid?.() ?? 0}`,
        "-tmp-worktree",
        "session-1",
        "tasks",
      );
      mkdirSync(tasksDir, { recursive: true });
      const outputFile = join(tasksDir, "bfast.output");
      writeFileSync(outputFile, "hi\n");
      queries[0].emit({
        type: "system",
        subtype: "task_started",
        task_id: "bfast",
        tool_use_id: toolUseId,
        description: "Say hi",
        task_type: "local_bash",
        is_backgrounded: true,
        uuid: "00000000-0000-4000-8000-000000000091",
        session_id: "session-1",
      });
      queries[0].emit({
        type: "system",
        subtype: "task_notification",
        task_id: "bfast",
        tool_use_id: toolUseId,
        status: "completed",
        output_file: "",
        summary: "done",
        uuid: "00000000-0000-4000-8000-000000000092",
        session_id: "session-1",
      });
      const closedItems = () =>
        assembleCapturedThreadEvents(bridge.messages, "claude-code").flatMap(
          (event) =>
            event.type === "item/backgroundTask/completed" ? [event.item] : [],
        );
      await vi.waitFor(() =>
        expect(closedItems()).toEqual([
          expect.objectContaining({ command: "echo hi", outputFile }),
        ]),
      );
    } finally {
      vi.unstubAllEnvs();
      queries[0]?.finish();
    }
  });
});
