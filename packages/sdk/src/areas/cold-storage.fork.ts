import type {
  ColdStorageSettingsResponse,
  ColdStorageSettingsUpdate,
  ColdStorageStatusResponse,
} from "@bb/server-contract";
import { signalRequestArgs, type CreateSdkAreaArgs } from "./common.js";

export interface ColdStorageReadArgs {
  signal?: AbortSignal;
}

export type ColdStorageUpdateSettingsArgs = ColdStorageSettingsUpdate &
  ColdStorageReadArgs;

export interface ExperimentalColdStorageArea {
  settings(args?: ColdStorageReadArgs): Promise<ColdStorageSettingsResponse>;
  status(args?: ColdStorageReadArgs): Promise<ColdStorageStatusResponse>;
  updateSettings(
    args: ColdStorageUpdateSettingsArgs,
  ): Promise<ColdStorageSettingsResponse>;
}

export function createColdStorageArea(
  args: CreateSdkAreaArgs,
): ExperimentalColdStorageArea {
  const { transport } = args;
  return {
    async settings(input = {}) {
      return transport.readJson(
        transport.api.v1["cold-storage"].settings.$get(
          {},
          ...signalRequestArgs(input.signal),
        ),
      );
    },
    async status(input = {}) {
      return transport.readJson(
        transport.api.v1["cold-storage"].status.$get(
          {},
          ...signalRequestArgs(input.signal),
        ),
      );
    },
    async updateSettings({ signal, ...update }) {
      return transport.readJson(
        transport.api.v1["cold-storage"].settings.$patch(
          { json: update },
          ...signalRequestArgs(signal),
        ),
      );
    },
  };
}
