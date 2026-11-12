import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type {
  Transport,
  TransportSendOptions,
} from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

export interface CreateMcpStdioTransportArgs {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export function createMcpStdioTransport(
  args: CreateMcpStdioTransportArgs,
): Transport {
  return new ExactEnvironmentStdioTransport(args);
}

class ExactEnvironmentStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;
  private readonly readBuffer = new ReadBuffer();
  private child: ChildProcessWithoutNullStreams | null = null;
  private closing = false;
  private closePromise: Promise<void> | null = null;

  constructor(private readonly args: CreateMcpStdioTransportArgs) {}

  async start(): Promise<void> {
    if (this.child !== null) throw new Error("MCP stdio transport already started");
    this.closing = false;
    this.closePromise = null;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.args.command, this.args.args, {
        cwd: this.args.cwd,
        env: this.args.env,
        shell: false,
        stdio: "pipe",
        windowsHide: true,
      });
      this.child = child;
      const fail = (error: Error) => {
        void this.close();
        reject(error);
      };
      child.once("error", fail);
      child.once("spawn", () => {
        child.off("error", fail);
        child.on("error", (error) => {
          this.onerror?.(error);
          void this.close();
        });
        resolve();
      });
      child.once("close", () => {
        const wasClosing = this.closing;
        this.child = null;
        this.readBuffer.clear();
        if (!wasClosing) this.onclose?.();
      });
      child.stdout.on("data", (chunk: Buffer) => {
        try {
          this.readBuffer.append(chunk);
          for (;;) {
            const message = this.readBuffer.readMessage();
            if (message === null) return;
            this.onmessage?.(message);
          }
        } catch (error) {
          this.onerror?.(asError(error));
          void this.close();
        }
      });
      child.stdin.on("error", (error) => {
        this.onerror?.(error);
        void this.close();
      });
      child.stdout.on("error", (error) => {
        this.onerror?.(error);
        void this.close();
      });
      child.stderr.resume();
    });
  }

  async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    const child = this.child;
    if (child === null || !child.stdin.writable) throw new Error("MCP stdio transport is not connected");
    await new Promise<void>((resolve, reject) => {
      child.stdin.write(serializeMessage(message), (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const child = this.child;
    if (child === null) return;
    this.closing = true;
    this.child = null;
    this.closePromise = (async () => {
      try {
        child.stdin.end();
      } catch {}
      await waitForExit(child, 2_000);
      if (!hasExited(child)) child.kill("SIGTERM");
      await waitForExit(child, 2_000);
      if (!hasExited(child)) {
        child.kill("SIGKILL");
        await waitForExit(child, 2_000);
        if (!hasExited(child)) await waitForExit(child);
      }
      this.readBuffer.clear();
      this.onclose?.();
    })();
    return this.closePromise;
  }
}

async function waitForExit(
  child: ChildProcessWithoutNullStreams,
  milliseconds?: number,
): Promise<void> {
  if (hasExited(child)) return;
  await new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const complete = () => {
      child.off("close", complete);
      if (timer) clearTimeout(timer);
      resolve();
    };
    child.once("close", complete);
    if (milliseconds !== undefined) timer = setTimeout(complete, milliseconds);
  });
}

function hasExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error("MCP stdio transport failed");
}
