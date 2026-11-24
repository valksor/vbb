import { randomUUID } from "node:crypto";
import {
  desktopThreadPreferenceCommandSchema,
  type DesktopThreadPreferenceMessage,
} from "@bb/config/desktop-thread-preference";
import type { PluginService } from "../plugins/plugin-service.js";

const TTL = 120_000;
type Input = { threadId: string; skipAutoReview: boolean };
type Prepared = Awaited<
  ReturnType<PluginService["prepareThreadPreferenceApproval"]>
>;
type Port = Pick<
  NodeJS.Process,
  "send" | "on" | "off" | "channel" | "connected"
>;
type Request = {
  generation: string;
  id: string;
  pluginId: string;
  method: string;
  expiresAt: number;
  active: boolean;
  dispatching: boolean;
  prepared?: Prepared;
  timer: ReturnType<typeof setTimeout>;
};
type Queued = {
  id: string;
  generation: string;
  pluginId: string;
  method: string;
  input: Input;
  expiresAt: number;
  active: boolean;
  prepared?: Prepared;
  ready?: Promise<void>;
  revoke(): void;
  timer: ReturnType<typeof setTimeout>;
};

export function createDesktopThreadPreferenceChannel(
  port: Port,
  plugins: Pick<
    PluginService,
    | "getRpcHandler"
    | "prepareThreadPreferenceApproval"
    | "invokeThreadPreferenceApproval"
  >,
  audit: (event: {
    pluginId: string;
    method: string;
    threadId: string;
    skipAutoReview: boolean;
  }) => void,
) {
  let generation: string | null = null;
  let disconnected = false;
  let queued: Queued | null = null;
  const requests = new Map<string, Request>();
  const used = new Set<string>();
  const terminal = new Map<string, "applied" | "cancelled" | "rejected">();
  const retiredGenerations = new Set<string>();
  const live = () =>
    !disconnected && port.connected !== false && generation !== null;
  const send = (message: DesktopThreadPreferenceMessage) => {
    if (disconnected || port.connected === false) return;
    try {
      port.send?.(message, (error) => {
        if (error) disconnect();
      });
    } catch {
      disconnect();
    }
  };
  const queueMessage = () => {
    if (!generation) return;
    const q = queued;
    const p = q?.prepared;
    send({
      channel: "bb-desktop-preference/queued",
      generation,
      request:
        q && p
          ? {
              id: q.id,
              title: p.descriptor.title,
              detail: p.input.skipAutoReview
                ? p.descriptor.checkingDetail
                : p.descriptor.clearingDetail,
              threadLabel: p.title,
              skipAutoReview: p.input.skipAutoReview,
              expiresAt: q.expiresAt,
            }
          : null,
    });
  };
  const dropQueue = () => {
    if (!queued) return;
    queued.active = false;
    queued.revoke();
    clearTimeout(queued.timer);
    queued = null;
    queueMessage();
  };
  const result = (
    r: Request,
    status: "applied" | "cancelled" | "rejected" | "unsupported",
  ) => {
    send({
      channel: "bb-desktop-preference/result",
      generation: r.generation,
      requestId: r.id,
      status,
    });
  };
  const revoke = (request: Request) => {
    request.active = false;
    clearTimeout(request.timer);
    if (requests.get(request.id) === request) requests.delete(request.id);
  };
  const settle = (request: Request, otherwise: "cancelled" | "rejected") => {
    const committed = request.prepared?.isCommitted() === true;
    const status = committed ? "applied" : otherwise;
    revoke(request);
    terminal.set(request.id, status);
    result(request, status);
  };
  const revokeAll = (reply: boolean) => {
    for (const request of requests.values()) {
      if (reply) settle(request, "cancelled");
      else revoke(request);
    }
    dropQueue();
  };
  function disconnect() {
    disconnected = true;
    revokeAll(false);
    generation = null;
  }
  const current = (r: Request) =>
    r.active &&
    live() &&
    generation === r.generation &&
    requests.get(r.id) === r &&
    Date.now() < r.expiresAt;
  const prepare = async (
    id: string,
    gen: string,
    pluginId: string,
    method: string,
    input: Input,
  ) => {
    if (used.has(id)) {
      send({
        channel: "bb-desktop-preference/result",
        generation: gen,
        requestId: id,
        status: "rejected",
      });
      return;
    }
    used.add(id);
    const r: Request = {
      id,
      pluginId,
      method,
      generation: gen,
      expiresAt: Date.now() + TTL,
      active: true,
      dispatching: false,
      timer: setTimeout(() => {
        settle(r, "rejected");
      }, TTL),
    };
    requests.set(id, r);
    let committedBeforePrepared = false;
    const onCommitted = () => {
      const prepared = r.prepared;
      if (!prepared) {
        committedBeforePrepared = true;
        return;
      }
      if (!prepared.isCommitted() || requests.get(r.id) !== r) return;
      audit({
        pluginId: r.pluginId,
        method: r.method,
        threadId: prepared.input.threadId,
        skipAutoReview: prepared.input.skipAutoReview,
      });
      settle(r, "rejected");
    };
    try {
      const p = await plugins.prepareThreadPreferenceApproval({
        pluginId,
        method,
        input,
        isCurrent: () => current(r),
        onCommitted,
      });
      r.prepared = p;
      if (committedBeforePrepared) {
        onCommitted();
        if (!r.active) return;
      }
      if (!current(r)) return;
      send({
        channel: "bb-desktop-preference/prompt",
        generation: gen,
        requestId: id,
        title: p.descriptor.title,
        detail: p.input.skipAutoReview
          ? p.descriptor.checkingDetail
          : p.descriptor.clearingDetail,
        threadLabel: p.title,
        skipAutoReview: p.input.skipAutoReview,
      });
    } catch {
      if (current(r)) {
        settle(r, "rejected");
      }
    }
  };
  const onMessage = (raw: unknown) => {
    const parsed = desktopThreadPreferenceCommandSchema.safeParse(raw);
    if (!parsed.success) return;
    const m = parsed.data;
    if (m.channel === "bb-desktop-preference/disconnected") {
      disconnect();
      return;
    }
    if (m.channel === "bb-desktop-preference/hello") {
      if (disconnected) return;
      if (generation !== m.generation) {
        if (retiredGenerations.has(m.generation)) return;
        if (generation) retiredGenerations.add(generation);
        revokeAll(true);
        used.clear();
        terminal.clear();
        generation = m.generation;
      }
      send({
        channel: "bb-desktop-preference/ready",
        generation: m.generation,
      });
      queueMessage();
      return;
    }
    if (!live() || m.generation !== generation) return;
    if (m.channel === "bb-desktop-preference/suspend") {
      revokeAll(true);
      retiredGenerations.add(m.generation);
      generation = null;
      return;
    }
    if (m.channel === "bb-desktop-preference/probe") {
      const lookup = plugins.getRpcHandler(m.pluginId, m.method);
      send({
        channel: "bb-desktop-preference/capability",
        generation: m.generation,
        requestId: m.requestId,
        supported:
          lookup.outcome === "found" && !!lookup.value.threadPreferenceApproval,
      });
    } else if (m.channel === "bb-desktop-preference/prepare") {
      void prepare(m.requestId, m.generation, m.pluginId, m.method, m.input);
    } else if (m.channel === "bb-desktop-preference/prepare-queued") {
      const q = queued;
      if (
        !q ||
        q.id !== m.queuedRequestId ||
        !q.prepared ||
        Date.now() >= q.expiresAt
      ) {
        send({
          channel: "bb-desktop-preference/result",
          generation: m.generation,
          requestId: m.requestId,
          status: "rejected",
        });
        return;
      }
      dropQueue();
      void prepare(m.requestId, m.generation, q.pluginId, q.method, q.input);
    } else if (m.channel === "bb-desktop-preference/dismiss") {
      if (queued?.id === m.queuedRequestId) dropQueue();
    } else if (m.channel === "bb-desktop-preference/cancel") {
      const r = requests.get(m.requestId);
      if (!r || r.generation !== m.generation) {
        send({
          channel: "bb-desktop-preference/result",
          generation: m.generation,
          requestId: m.requestId,
          status: terminal.get(m.requestId) ?? "cancelled",
        });
        return;
      }
      settle(r, "cancelled");
    } else if (m.channel === "bb-desktop-preference/confirm") {
      const r = requests.get(m.requestId);
      const previous = terminal.get(m.requestId);
      if (!r && previous) {
        send({
          channel: "bb-desktop-preference/result",
          generation: m.generation,
          requestId: m.requestId,
          status: previous,
        });
        return;
      }
      if (r?.generation === m.generation && r.dispatching) return;
      if (r?.generation === m.generation && !current(r)) {
        settle(r, "rejected");
        return;
      }
      if (!r || r.generation !== m.generation || !current(r) || !r.prepared) {
        send({
          channel: "bb-desktop-preference/result",
          generation: m.generation,
          requestId: m.requestId,
          status: "rejected",
        });
        return;
      }
      r.dispatching = true;
      const p = r.prepared;
      void plugins.invokeThreadPreferenceApproval(p.approval).then(
        () => {
          if (requests.get(r.id) === r) settle(r, "rejected");
        },
        () => {
          if (requests.get(r.id) === r) settle(r, "rejected");
        },
      );
    }
  };
  port.on("message", onMessage);
  port.on("disconnect", disconnect);
  port.channel?.unref();
  return {
    async enqueue(
      pluginId: string,
      method: string,
      input: Input,
    ): Promise<
      | { status: "pending"; requestId: string }
      | { status: "busy" | "unavailable" }
    > {
      if (!live() || !generation) return { status: "unavailable" };
      if (queued && Date.now() >= queued.expiresAt) dropQueue();
      if (queued) {
        const existing = queued;
        if (
          existing.pluginId !== pluginId ||
          existing.method !== method ||
          existing.input.threadId !== input.threadId ||
          existing.input.skipAutoReview !== input.skipAutoReview
        )
          return { status: "busy" };
        try {
          await existing.ready;
        } catch (error) {
          if (
            !existing.active ||
            !live() ||
            generation !== existing.generation ||
            Date.now() >= existing.expiresAt
          )
            return { status: "unavailable" };
          throw error;
        }
        return existing.active &&
          queued === existing &&
          live() &&
          Date.now() < existing.expiresAt
          ? { status: "pending", requestId: existing.id }
          : { status: "unavailable" };
      }
      let revokeQueue!: () => void;
      const revoked = new Promise<null>((resolve) => {
        revokeQueue = () => resolve(null);
      });
      const q: Queued = {
        id: randomUUID(),
        generation,
        pluginId,
        method,
        input,
        expiresAt: Date.now() + TTL,
        active: true,
        revoke: revokeQueue,
        timer: setTimeout(() => {
          if (queued === q) dropQueue();
        }, TTL),
      };
      queued = q;
      q.ready = Promise.race([
        plugins.prepareThreadPreferenceApproval({
          pluginId,
          method,
          input,
          isCurrent: () =>
            q.active &&
            queued === q &&
            live() &&
            generation === q.generation &&
            Date.now() < q.expiresAt,
        }),
        revoked,
      ]).then((prepared) => {
        if (prepared && q.active && queued === q) q.prepared = prepared;
      });
      try {
        await q.ready;
      } catch (error) {
        const unavailable =
          !q.active ||
          !live() ||
          generation !== q.generation ||
          Date.now() >= q.expiresAt;
        if (queued === q) dropQueue();
        if (unavailable) return { status: "unavailable" };
        throw error;
      }
      if (
        !q.active ||
        queued !== q ||
        !live() ||
        generation !== q.generation ||
        Date.now() >= q.expiresAt
      ) {
        if (queued === q) dropQueue();
        return { status: "unavailable" };
      }
      queueMessage();
      return { status: "pending", requestId: q.id };
    },
    dispose() {
      port.off("message", onMessage);
      port.off("disconnect", disconnect);
      disconnect();
    },
  };
}
export type DesktopThreadPreferenceChannel = ReturnType<
  typeof createDesktopThreadPreferenceChannel
>;
