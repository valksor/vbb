import type { TerminalHandoffInteraction } from "@bb/domain";
import type {
  CreateTerminalHandoffRequest,
  LaunchTerminalHandoffRequest,
  ResolveTerminalHandoffRequest,
  TerminalHandoffTargets,
} from "@bb/server-contract";
import { signalRequestArgs, type CreateSdkAreaArgs } from "./common.js";

export type TerminalHandoffCreateArgs = CreateTerminalHandoffRequest & {
  threadId: string;
};
export type TerminalHandoffGetArgs = {
  handoffId: string;
  signal?: AbortSignal;
};
export type TerminalHandoffLaunchArgs = LaunchTerminalHandoffRequest & {
  handoffId: string;
};
export type TerminalHandoffResolveArgs = ResolveTerminalHandoffRequest & {
  handoffId: string;
};
export interface TerminalHandoffsArea {
  create(args: TerminalHandoffCreateArgs): Promise<TerminalHandoffInteraction>;
  get(args: TerminalHandoffGetArgs): Promise<TerminalHandoffInteraction>;
  targets(args: TerminalHandoffGetArgs): Promise<TerminalHandoffTargets>;
  launch(args: TerminalHandoffLaunchArgs): Promise<TerminalHandoffInteraction>;
  resolve(
    args: TerminalHandoffResolveArgs,
  ): Promise<TerminalHandoffInteraction>;
}
export function createTerminalHandoffsArea({
  transport,
}: CreateSdkAreaArgs): TerminalHandoffsArea {
  return {
    create({ threadId, ...json }) {
      return transport.readJson(
        transport.api.v1.threads[":id"]["terminal-handoffs"].$post({
          param: { id: threadId },
          json,
        }),
      );
    },
    get({ handoffId, signal }) {
      return transport.readJson(
        transport.api.v1["terminal-handoffs"][":handoffId"].$get(
          { param: { handoffId } },
          ...signalRequestArgs(signal),
        ),
      );
    },
    targets({ handoffId, signal }) {
      return transport.readJson(
        transport.api.v1["terminal-handoffs"][":handoffId"].targets.$get(
          { param: { handoffId } },
          ...signalRequestArgs(signal),
        ),
      );
    },
    launch({ handoffId, ...json }) {
      return transport.readJson(
        transport.api.v1["terminal-handoffs"][":handoffId"].launch.$post({
          param: { handoffId },
          json,
        }),
      );
    },
    resolve({ handoffId, ...json }) {
      return transport.readJson(
        transport.api.v1["terminal-handoffs"][":handoffId"].resolve.$post({
          param: { handoffId },
          json,
        }),
      );
    },
  };
}
