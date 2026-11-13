import {
  deleteSpaceResponseSchema,
  spaceDetailResponseSchema,
  spaceSchema,
  type CreateSpaceRequest,
  type DeleteSpaceRequest,
  type DeleteSpaceResponse,
  type Space,
  type SpaceDetailResponse,
  type UpdateSpaceRequest,
} from "@bb/server-contract";
import { signalRequestArgs, type CreateSdkAreaArgs } from "./common.js";

export interface SpacesReadArgs {
  signal?: AbortSignal;
}

export interface SpacesGetArgs extends SpacesReadArgs {
  id: string;
}

export type SpacesCreateArgs = CreateSpaceRequest & SpacesReadArgs;
export type SpacesUpdateArgs = UpdateSpaceRequest & SpacesReadArgs;
export type SpacesDeleteArgs = DeleteSpaceRequest & SpacesReadArgs;

export interface ExperimentalSpacesArea {
  create(args: SpacesCreateArgs): Promise<Space>;
  delete(args: SpacesDeleteArgs): Promise<DeleteSpaceResponse>;
  get(args: SpacesGetArgs): Promise<SpaceDetailResponse>;
  list(args?: SpacesReadArgs): Promise<Space[]>;
  update(args: SpacesUpdateArgs): Promise<Space>;
}

export function createSpacesArea(
  args: CreateSdkAreaArgs,
): ExperimentalSpacesArea {
  const { transport } = args;
  return {
    async create({ signal, ...json }) {
      const body = await transport.readJson(
        transport.api.v1.spaces.$post({ json }, ...signalRequestArgs(signal)),
      );
      return spaceSchema.parse(body);
    },
    async delete({ signal, ...json }) {
      const body = await transport.readJson(
        transport.api.v1.spaces.$delete({ json }, ...signalRequestArgs(signal)),
      );
      return deleteSpaceResponseSchema.parse(body);
    },
    async get({ id, signal }) {
      const body = await transport.readJson(
        transport.api.v1.spaces[":id"].$get(
          { param: { id } },
          ...signalRequestArgs(signal),
        ),
      );
      return spaceDetailResponseSchema.parse(body);
    },
    async list(input = {}) {
      const body = await transport.readJson(
        transport.api.v1.spaces.$get({}, ...signalRequestArgs(input.signal)),
      );
      return spaceSchema.array().parse(body);
    },
    async update({ signal, ...json }) {
      const body = await transport.readJson(
        transport.api.v1.spaces.$patch({ json }, ...signalRequestArgs(signal)),
      );
      return spaceSchema.parse(body);
    },
  };
}
