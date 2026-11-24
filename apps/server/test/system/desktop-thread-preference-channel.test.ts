import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopThreadPreferenceChannel } from "../../src/services/system/desktop-thread-preference-channel.js";
import type { PluginService } from "../../src/services/plugins/plugin-service.js";

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, randomUUID: vi.fn(actual.randomUUID) };
});

const input = { threadId: "thread", skipAutoReview: true };
const descriptor = {
  title: "Approval",
  checkingDetail: "Checking",
  clearingDetail: "Clearing",
};
function setup() {
  const port = new EventEmitter() as EventEmitter &
    Pick<NodeJS.Process, "send" | "on" | "off" | "channel" | "connected">;
  const messages: Array<Record<string, unknown>> = [];
  port.send = ((message: Record<string, unknown>) => {
    messages.push(message);
    return true;
  }) as NodeJS.Process["send"];
  let committed = false;
  let normalizedInput = input;
  let current = () => false;
  let onCommitted = () => {};
  const prepare = vi.fn(
    async (args: { isCurrent: () => boolean; onCommitted?: () => void }) => {
      current = args.isCurrent;
      onCommitted = args.onCommitted ?? (() => {});
      return {
        approval: {},
        input: normalizedInput,
        title: "Thread",
        descriptor,
        isCommitted: () => committed,
      };
    },
  );
  const invoke = vi.fn(async () => {
    if (current()) {
      committed = true;
      onCommitted();
    }
    return { ok: committed };
  });
  const plugins = {
    getRpcHandler: () => ({
      outcome: "found",
      value: { threadPreferenceApproval: descriptor },
    }),
    prepareThreadPreferenceApproval: prepare,
    invokeThreadPreferenceApproval: invoke,
  } as unknown as PluginService;
  const audit = vi.fn();
  const channel = createDesktopThreadPreferenceChannel(port, plugins, audit);
  const command = (channelName: string, fields: object = {}) =>
    port.emit("message", {
      channel: `bb-desktop-preference/${channelName}`,
      generation: "g1",
      ...fields,
    });
  const flush = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  const hello = () => command("hello");
  const start = async (id = "r1") => {
    command("prepare", { requestId: id, pluginId: "p", method: "m", input });
    await flush();
  };
  const results = () =>
    messages.filter((m) => m.channel === "bb-desktop-preference/result");
  return {
    channel,
    port,
    messages,
    prepare,
    invoke,
    audit,
    command,
    flush,
    hello,
    start,
    results,
    commit: () => {
      if (current()) {
        committed = true;
        onCommitted();
      }
    },
    setNormalizedInput: (value: typeof input) => {
      normalizedInput = value;
    },
    current: () => current(),
  };
}
afterEach(() => {
  vi.useRealTimers();
});

describe("desktop thread preference channel", () => {
  it("requires hello and handles queue contention and dismissal", async () => {
    const t = setup();
    expect(await t.channel.enqueue("p", "m", input)).toEqual({
      status: "unavailable",
    });
    t.hello();
    const first = await t.channel.enqueue("p", "m", input);
    expect(first.status).toBe("pending");
    expect(await t.channel.enqueue("p", "m", input)).toEqual(first);
    expect(
      await t.channel.enqueue("p", "m", { ...input, skipAutoReview: false }),
    ).toEqual({ status: "busy" });
    if (first.status === "pending")
      t.command("dismiss", { queuedRequestId: first.requestId });
    expect(t.messages.at(-1)).toMatchObject({
      channel: "bb-desktop-preference/queued",
      request: null,
    });
    t.channel.dispose();
  });
  it("revalidates a queued request and expires an untouched queue", async () => {
    vi.useFakeTimers();
    const t = setup();
    t.hello();
    const queued = await t.channel.enqueue("p", "m", input);
    if (queued.status !== "pending") throw new Error("request was not queued");
    t.command("prepare-queued", {
      requestId: "r1",
      queuedRequestId: queued.requestId,
    });
    await t.flush();
    expect(t.prepare).toHaveBeenCalledTimes(2);
    expect(
      t.messages.some((m) => m.channel === "bb-desktop-preference/prompt"),
    ).toBe(true);
    const next = await t.channel.enqueue("p", "m", input);
    expect(next.status).toBe("pending");
    vi.advanceTimersByTime(120_000);
    expect(t.messages.at(-1)).toMatchObject({
      channel: "bb-desktop-preference/queued",
      request: null,
    });
    expect(t.invoke).not.toHaveBeenCalled();
    t.channel.dispose();
  });
  it.each(["expiry", "dismiss", "suspend"])(
    "settles stalled queued preparation on %s",
    async (action) => {
      vi.useFakeTimers();
      const t = setup();
      t.hello();
      const queueId = "00000000-0000-4000-8000-000000000001";
      vi.mocked(randomUUID).mockReturnValueOnce(queueId);
      let finish!: () => void;
      const original = t.prepare.getMockImplementation()!;
      t.prepare.mockImplementation(async (args) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return original(args);
      });
      const first = t.channel.enqueue("p", "m", input);
      const duplicate = t.channel.enqueue("p", "m", input);
      expect(await t.channel.enqueue("other", "m", input)).toEqual({
        status: "busy",
      });
      if (action === "expiry") vi.advanceTimersByTime(120_000);
      else if (action === "dismiss")
        t.command("dismiss", { queuedRequestId: queueId });
      else t.command("suspend");
      expect(await first).toEqual({ status: "unavailable" });
      expect(await duplicate).toEqual({ status: "unavailable" });
      const count = t.messages.length;
      finish();
      await t.flush();
      expect(t.messages).toHaveLength(count);
      expect(
        t.messages.some(
          (m) =>
            m.channel === "bb-desktop-preference/queued" && m.request !== null,
        ),
      ).toBe(false);
      t.channel.dispose();
    },
  );
  it("handles a commit callback before preparation resolves", async () => {
    const t = setup();
    t.hello();
    let finish!: () => void;
    t.prepare.mockImplementation(async (args) => {
      args.onCommitted?.();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return {
        approval: {},
        input: { threadId: "normalized", skipAutoReview: false },
        title: "Thread",
        descriptor,
        isCommitted: () => true,
      };
    });
    t.command("prepare", {
      requestId: "r1",
      pluginId: "p",
      method: "m",
      input,
    });
    expect(t.audit).not.toHaveBeenCalled();
    finish();
    await t.flush();
    expect(t.audit).toHaveBeenCalledExactlyOnceWith({
      pluginId: "p",
      method: "m",
      threadId: "normalized",
      skipAutoReview: false,
    });
    expect(t.results().map((m) => m.status)).toEqual(["applied"]);
    expect(
      t.messages.some((m) => m.channel === "bb-desktop-preference/prompt"),
    ).toBe(false);
    t.channel.dispose();
  });
  it("expires approvals and rejects replay", async () => {
    vi.useFakeTimers();
    const t = setup();
    t.hello();
    await t.start();
    vi.advanceTimersByTime(120_000);
    t.command("confirm", { requestId: "r1" });
    t.command("prepare", {
      requestId: "r1",
      pluginId: "p",
      method: "m",
      input,
    });
    expect(t.invoke).not.toHaveBeenCalled();
    expect(t.results().map((m) => m.status)).toEqual([
      "rejected",
      "rejected",
      "rejected",
    ]);
    t.channel.dispose();
  });
  it("revokes during asynchronous preparation", async () => {
    const t = setup();
    t.hello();
    let finish!: () => void;
    const original = t.prepare.getMockImplementation()!;
    t.prepare.mockImplementation(async (args) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return original(args);
    });
    t.command("prepare", {
      requestId: "r1",
      pluginId: "p",
      method: "m",
      input,
    });
    t.command("cancel", { requestId: "r1" });
    finish();
    await t.flush();
    expect(t.current()).toBe(false);
    expect(
      t.messages.some((m) => m.channel === "bb-desktop-preference/prompt"),
    ).toBe(false);
    t.channel.dispose();
  });
  it.each(["cancel", "disconnected", "switch", "suspend", "expiry"])(
    "revokes during dispatch on %s",
    async (action) => {
      if (action === "expiry") vi.useFakeTimers();
      const t = setup();
      t.hello();
      await t.start();
      let finish!: () => void;
      t.invoke.mockImplementation(async () => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return { ok: t.current() };
      });
      t.command("confirm", { requestId: "r1" });
      if (action === "expiry") vi.advanceTimersByTime(120_000);
      else if (action === "switch") t.command("hello", { generation: "g2" });
      else if (action === "disconnected")
        t.port.emit("message", {
          channel: "bb-desktop-preference/disconnected",
        });
      else if (action === "suspend") t.command("suspend");
      else t.command("cancel", { requestId: "r1" });
      expect(t.current()).toBe(false);
      if (action !== "disconnected")
        expect(t.results().at(-1)?.status).toBe(
          action === "expiry" ? "rejected" : "cancelled",
        );
      const count = t.results().length;
      finish();
      await t.flush();
      expect(t.results()).toHaveLength(count);
      expect(t.audit).not.toHaveBeenCalled();
      t.channel.dispose();
    },
  );
  it("ignores duplicate confirmation while a handler never settles", async () => {
    const t = setup();
    t.hello();
    await t.start();
    t.invoke.mockImplementation(() => new Promise(() => {}));
    t.command("confirm", { requestId: "r1" });
    t.command("confirm", { requestId: "r1" });
    expect(t.invoke).toHaveBeenCalledTimes(1);
    expect(t.results()).toHaveLength(0);
    t.command("cancel", { requestId: "r1" });
    expect(t.results().at(-1)?.status).toBe("cancelled");
    expect(t.audit).not.toHaveBeenCalled();
    t.commit();
    expect(t.audit).not.toHaveBeenCalled();
    t.channel.dispose();
  });
  it("rejects a successful handler that did not commit", async () => {
    const t = setup();
    t.hello();
    await t.start();
    t.invoke.mockResolvedValue({ ok: true });
    t.command("confirm", { requestId: "r1" });
    await t.flush();
    expect(t.results().at(-1)?.status).toBe("rejected");
    expect(t.audit).not.toHaveBeenCalled();
    t.channel.dispose();
  });
  it.each(["cancel", "expiry", "suspend", "switch"])(
    "reports applied when commit wins before %s and the handler stalls",
    async (action) => {
      if (action === "expiry") vi.useFakeTimers();
      const t = setup();
      t.setNormalizedInput({ threadId: "normalized", skipAutoReview: false });
      t.hello();
      await t.start();
      let finish!: () => void;
      t.invoke.mockImplementation(async () => {
        t.commit();
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return { ok: false };
      });
      t.command("confirm", { requestId: "r1" });
      expect(t.audit).toHaveBeenCalledOnce();
      expect(t.results().map((item) => item.status)).toEqual(["applied"]);
      t.command("confirm", { requestId: "r1" });
      expect(t.results().map((item) => item.status)).toEqual([
        "applied",
        "applied",
      ]);
      expect(t.invoke).toHaveBeenCalledTimes(1);
      if (action === "expiry") vi.advanceTimersByTime(120_000);
      else if (action === "suspend") t.command("suspend");
      else if (action === "switch") t.command("hello", { generation: "g2" });
      else t.command("cancel", { requestId: "r1" });
      expect(t.results().at(-1)?.status).toBe("applied");
      finish();
      await t.flush();
      expect(t.results()).toHaveLength(action === "cancel" ? 3 : 2);
      expect(t.audit).toHaveBeenCalledExactlyOnceWith({
        pluginId: "p",
        method: "m",
        threadId: "normalized",
        skipAutoReview: false,
      });
      t.channel.dispose();
    },
  );
});

it("does not invoke a protected handler from either HTTP route", async () => {
  const { createTestAppHarness } = await import("../helpers/test-app.js");
  const { seedHost, seedProjectWithSource, seedEnvironment, seedThread } =
    await import("../helpers/seed.js");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { z } = await import("zod");
  const { defineRpcContract } = await import("@get-bb/plugin-sdk");
  const harness = await createTestAppHarness();
  const dir = await mkdtemp(join(tmpdir(), "bb-preference-http-"));
  try {
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "bb-plugin-approval-http",
        version: "0.1.0",
        bb: {
          name: "Approval",
          description: "Approval",
          branding: { icon: "Zap" },
          server: "./server.ts",
        },
      }),
    );
    await writeFile(
      join(dir, "server.ts"),
      "export default function plugin() {}\n",
    );
    await harness.pluginService.installPath(dir);
    const api = harness.pluginService.getApi("approval-http");
    if (!api) throw new Error("fixture plugin did not load");
    const handler = vi.fn(() => true);
    api.rpc.register(
      defineRpcContract({
        set: {
          input: z.object({
            threadId: z.string(),
            skipAutoReview: z.boolean(),
          }),
          output: z.boolean(),
          experimental_threadPreferenceApproval: {
            ...descriptor,
            preferenceKeyPrefix: "preference:",
            deferralKeyPrefix: "deferral:",
          },
        },
      }),
      { set: handler },
    );
    const host = seedHost(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, {
      hostId: host.id,
    });
    const environment = seedEnvironment(harness.deps, {
      hostId: host.id,
      projectId: project.id,
    });
    const thread = seedThread(harness.deps, {
      projectId: project.id,
      environmentId: environment.id,
    });
    const request = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: thread.id, skipAutoReview: true }),
    };
    const queued = await harness.app.request(
      "/api/v1/plugins/approval-http/rpc/set/request-confirmation",
      request,
    );
    expect(queued.status).toBe(200);
    expect(await queued.json()).toEqual({ status: "unavailable" });
    const direct = await harness.app.request(
      "/api/v1/plugins/approval-http/rpc/set",
      request,
    );
    expect(direct.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  } finally {
    await harness.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});
