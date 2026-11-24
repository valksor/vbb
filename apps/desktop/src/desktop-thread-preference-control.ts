import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type { WebContents } from "electron";
import {
  desktopThreadPreferenceMessageSchema,
  type DesktopThreadPreferenceCommand,
  type DesktopThreadPreferenceMessage,
} from "@bb/config/desktop-thread-preference";

type Result = "applied" | "cancelled" | "rejected" | "unsupported";
type Prompt = Extract<
  DesktopThreadPreferenceMessage,
  { channel: "bb-desktop-preference/prompt" }
>;
type Queue = NonNullable<
  Extract<
    DesktopThreadPreferenceMessage,
    { channel: "bb-desktop-preference/queued" }
  >["request"]
>;
type Request = {
  pluginId: string;
  method: string;
  input: { threadId: string; skipAutoReview: boolean };
};
type Binding = {
  isCurrent(): boolean;
  show(prompt: Prompt, signal: AbortSignal): Promise<boolean>;
};
type Pending = {
  binding: Binding | null;
  resolve(value: Result | boolean): void;
  kind: "probe" | "confirm";
  cancelled: boolean;
  modal: AbortController;
};

export function createThreadPreferenceBindings<T>(
  invalidate: (binding: T) => void,
) {
  const windows = new Map<number, Set<T>>();
  return {
    add(id: number, binding: T): () => void {
      const bindings = windows.get(id) ?? new Set<T>();
      bindings.add(binding);
      windows.set(id, bindings);
      return () => {
        bindings.delete(binding);
        if (bindings.size === 0 && windows.get(id) === bindings)
          windows.delete(id);
      };
    },
    invalidate(id: number): void {
      const bindings = windows.get(id);
      if (!bindings) return;
      windows.delete(id);
      for (const binding of bindings) invalidate(binding);
    },
  };
}

export function createThreadPreferenceDocuments(args: {
  suspend(): Promise<void>;
  attach(): boolean;
}) {
  const documents = new Set<number>();
  let enabled = true;
  let attached = false;
  let suspension: Promise<void> = Promise.resolve();
  const stop = (): Promise<void> => {
    if (attached) {
      attached = false;
      suspension = args.suspend();
    }
    return suspension;
  };
  const start = (): void => {
    void suspension.then(() => {
      if (enabled && documents.size > 0 && !attached) attached = args.attach();
    });
  };
  return {
    has(id: number): boolean {
      return documents.has(id);
    },
    left(id: number): void {
      documents.delete(id);
      if (documents.size === 0) void stop();
    },
    entered(id: number): void {
      documents.add(id);
      start();
    },
    async suspend(): Promise<void> {
      enabled = false;
      documents.clear();
      await stop();
    },
    resume(): void {
      enabled = true;
      start();
    },
  };
}

export function registerThreadPreferenceDocumentEvents(args: {
  contents: WebContents;
  id: number;
  invalidate(id: number): void;
  documents: ReturnType<typeof createThreadPreferenceDocuments>;
  isVerified(): boolean;
}): void {
  const leave = (): void => {
    args.invalidate(args.id);
    args.documents.left(args.id);
  };
  const enter = (): void => {
    args.invalidate(args.id);
    if (args.isVerified()) args.documents.entered(args.id);
    else args.documents.left(args.id);
  };
  args.contents.on(
    "did-start-navigation",
    (_event, _url, isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      if (isInPlace) args.invalidate(args.id);
      else leave();
    },
  );
  args.contents.on("did-navigate", enter);
  args.contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
    if (!isMainFrame) return;
    args.invalidate(args.id);
    if (args.documents.has(args.id) && !args.isVerified())
      args.documents.left(args.id);
  });
  args.contents.on("render-process-gone", leave);
}

export async function reviewThreadPreferenceMenu<T>(args: {
  focused: T | null;
  windows: readonly T[];
  isVerified(window: T): boolean;
  review(window: T): Promise<void>;
  unavailable(): Promise<void>;
}): Promise<void> {
  const window = [args.focused, ...args.windows].find(
    (candidate): candidate is T =>
      candidate !== null && args.isVerified(candidate),
  );
  if (window === undefined) await args.unavailable();
  else await args.review(window);
}

export function isThreadPreferenceSender(args: {
  isAppWindow: boolean;
  isMainFrame: boolean;
  documentUrl: string;
  targetUrl: string | null;
}): boolean {
  if (!args.isAppWindow || !args.isMainFrame || args.targetUrl === null)
    return false;
  try {
    const target = new URL(args.targetUrl);
    const document = new URL(args.documentUrl);
    const base = target.pathname.endsWith("/")
      ? target.pathname
      : `${target.pathname}/`;
    return (
      document.origin === target.origin &&
      (document.pathname === target.pathname ||
        document.pathname.startsWith(base))
    );
  } catch {
    return false;
  }
}

export function createDesktopThreadPreferenceControl(
  onQueueChange: () => void,
) {
  let child: ChildProcess | null = null;
  let generation = "";
  let ready = false;
  let active = false;
  let queue: Queue | null = null;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<string, Pending>();
  const readyWaiters = new Set<(ready: boolean) => void>();
  const resolveReady = (value: boolean): void => {
    for (const resolve of readyWaiters) resolve(value);
    readyWaiters.clear();
  };
  const waitForReady = (): Promise<boolean> => {
    if (ready) return Promise.resolve(true);
    if (!child?.connected) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        readyWaiters.delete(done);
        resolve(false);
      }, 5_000);
      const done = (value: boolean): void => {
        clearTimeout(timer);
        resolve(value);
      };
      readyWaiters.add(done);
    });
  };
  const send = (command: DesktopThreadPreferenceCommand): void => {
    if (child?.connected) child.send(command, () => undefined);
  };
  const setQueue = (next: Queue | null): void => {
    clearTimeout(expiryTimer);
    queue = next !== null && next.expiresAt > Date.now() ? next : null;
    if (queue !== null)
      expiryTimer = setTimeout(
        () => setQueue(queue),
        Math.min(queue.expiresAt - Date.now(), 2_147_483_647),
      );
    onQueueChange();
  };
  const settle = (id: string, value: Result | boolean): void => {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    item.modal.abort();
    item.resolve(value);
  };
  const cancel = (id: string, item: Pending): void => {
    if (item.kind === "probe") {
      settle(id, false);
      return;
    }
    if (!item.cancelled) {
      item.cancelled = true;
      item.modal.abort();
      send({
        channel: "bb-desktop-preference/cancel",
        generation,
        requestId: id,
      });
    }
  };
  const onMessage = (raw: unknown): void => {
    const parsed = desktopThreadPreferenceMessageSchema.safeParse(raw);
    if (!parsed.success) return;
    const message = parsed.data;
    if (message.channel === "bb-desktop-preference/runtime-disconnected") {
      disconnected();
      return;
    }
    if (message.generation !== generation) return;
    if (!active && message.channel !== "bb-desktop-preference/result") return;
    if (message.channel === "bb-desktop-preference/ready") {
      ready = true;
      resolveReady(true);
      onQueueChange();
      return;
    }
    if (message.channel === "bb-desktop-preference/queued") {
      setQueue(message.request);
      return;
    }
    const item = pending.get(message.requestId);
    if (!item) return;
    if (
      message.channel === "bb-desktop-preference/capability" &&
      item.kind === "probe"
    )
      settle(message.requestId, message.supported);
    if (
      message.channel === "bb-desktop-preference/result" &&
      item.kind === "confirm"
    )
      settle(message.requestId, message.status);
    if (
      message.channel === "bb-desktop-preference/prompt" &&
      item.kind === "confirm" &&
      !item.cancelled &&
      item.binding
    ) {
      const binding = item.binding;
      if (!binding.isCurrent()) {
        cancel(message.requestId, item);
        return;
      }
      void binding.show(message, item.modal.signal).then(
        (approved) => {
          if (pending.get(message.requestId) !== item || item.cancelled) return;
          if (!approved || !binding.isCurrent()) {
            cancel(message.requestId, item);
            return;
          }
          send({
            channel: "bb-desktop-preference/confirm",
            generation,
            requestId: message.requestId,
          });
        },
        () => {
          if (pending.get(message.requestId) === item)
            cancel(message.requestId, item);
        },
      );
    }
  };
  const disconnected = (): void => {
    ready = false;
    active = false;
    resolveReady(false);
    child?.off("message", onMessage);
    child?.off("disconnect", disconnected);
    child?.off("exit", disconnected);
    child = null;
    setQueue(null);
    for (const [id, item] of pending)
      settle(id, item.kind === "probe" ? false : "unsupported");
  };
  const request = (
    command:
      | Omit<
          Extract<
            DesktopThreadPreferenceCommand,
            { channel: "bb-desktop-preference/prepare" }
          >,
          "generation" | "requestId"
        >
      | Omit<
          Extract<
            DesktopThreadPreferenceCommand,
            { channel: "bb-desktop-preference/prepare-queued" }
          >,
          "generation" | "requestId"
        >,
    binding: Binding,
  ): Promise<Result> => {
    if (!ready || !child?.connected || !binding.isCurrent())
      return Promise.resolve("unsupported");
    const requestId = randomUUID();
    return new Promise((resolve) => {
      pending.set(requestId, {
        binding,
        kind: "confirm",
        cancelled: false,
        modal: new AbortController(),
        resolve: (value) => resolve(value as Result),
      });
      send({ ...command, generation, requestId });
    });
  };
  return {
    attach(next: ChildProcess, nextGeneration: string): void {
      disconnected();
      child = next;
      generation = nextGeneration;
      active = true;
      child.on("message", onMessage);
      child.once("disconnect", disconnected);
      child.once("exit", disconnected);
      send({ channel: "bb-desktop-preference/hello", generation });
    },
    async suspend(): Promise<void> {
      ready = false;
      active = false;
      resolveReady(false);
      setQueue(null);
      const waiting = [...pending]
        .filter(([, item]) => item.kind === "confirm")
        .map(
          ([id, item]) =>
            new Promise<void>((resolve) => {
              const previous = item.resolve;
              item.resolve = (value) => {
                previous(value);
                resolve();
              };
              cancel(id, item);
            }),
        );
      for (const [id, item] of pending)
        if (item.kind === "probe") cancel(id, item);
      send({ channel: "bb-desktop-preference/suspend", generation });
      await Promise.all(waiting);
      disconnected();
    },
    invalidate(binding: Binding): void {
      for (const [id, item] of pending)
        if (item.binding === binding) cancel(id, item);
    },
    async probe(
      input: { pluginId: string; method: string },
      binding: Binding,
    ): Promise<boolean> {
      if (
        !binding.isCurrent() ||
        !(await waitForReady()) ||
        !binding.isCurrent() ||
        !child?.connected
      )
        return false;
      const requestId = randomUUID();
      return new Promise((resolve) => {
        pending.set(requestId, {
          binding,
          kind: "probe",
          cancelled: false,
          modal: new AbortController(),
          resolve: (value) => resolve(value === true && binding.isCurrent()),
        });
        send({
          channel: "bb-desktop-preference/probe",
          generation,
          requestId,
          ...input,
        });
      });
    },
    confirm(input: Request, binding: Binding): Promise<Result> {
      return request(
        { channel: "bb-desktop-preference/prepare", ...input },
        binding,
      );
    },
    async reviewQueued(
      binding: Binding,
      onRejected: () => Promise<void>,
    ): Promise<Result> {
      const result: Promise<Result> =
        queue === null
          ? Promise.resolve("unsupported")
          : request(
              {
                channel: "bb-desktop-preference/prepare-queued",
                queuedRequestId: queue.id,
              },
              binding,
            );
      const status = await result;
      if (status === "rejected" || status === "unsupported") await onRejected();
      return status;
    },
    dismiss(): void {
      if (ready && queue !== null)
        send({
          channel: "bb-desktop-preference/dismiss",
          generation,
          queuedRequestId: queue.id,
        });
    },
    hasQueue(): boolean {
      return ready && queue !== null && queue.expiresAt > Date.now();
    },
  };
}
