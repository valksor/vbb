import { join } from "node:path";
import type { SpaceRow } from "@bb/db";
import type { Space } from "@bb/server-contract";

export function serverSpaceDirectory(dataDir: string, spaceId: string): string {
  return join(dataDir, "spaces", spaceId);
}

export function toSpaceResponse(dataDir: string, row: SpaceRow): Space {
  return {
    id: row.id,
    name: row.name,
    brief: row.brief,
    briefUpdatedBy: row.briefUpdatedBy,
    directory: serverSpaceDirectory(dataDir, row.id),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
