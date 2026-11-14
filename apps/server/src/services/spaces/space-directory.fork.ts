import { lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  listLockedSpaceIds,
  listSpaceProjectIds,
  type SpaceRow,
} from "@bb/db";
import type { Space } from "@bb/server-contract";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";

export function serverSpaceDirectory(
  dataDir: string,
  space: Pick<SpaceRow, "directoryRoot" | "id">,
): string {
  return space.directoryRoot === null
    ? join(dataDir, "spaces", space.id)
    : join(space.directoryRoot, ".bb", "spaces", space.id);
}

export function toSpaceResponses(
  deps: Pick<AppDeps, "db">,
  dataDir: string,
  rows: SpaceRow[],
): Space[] {
  const ids = rows.map((row) => row.id);
  const projectIds = listSpaceProjectIds(deps.db, ids);
  const locked = listLockedSpaceIds(deps.db, ids);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    brief: row.brief,
    briefUpdatedBy: row.briefUpdatedBy,
    directory: serverSpaceDirectory(dataDir, row),
    directoryRoot: row.directoryRoot,
    directoryLocked: locked.has(row.id),
    projectIds: projectIds.get(row.id) ?? [],
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }));
}

export function toSpaceResponse(
  deps: Pick<AppDeps, "db">,
  dataDir: string,
  row: SpaceRow,
): Space {
  return toSpaceResponses(deps, dataDir, [row])[0]!;
}

function invalidDirectory(message: string): ApiError {
  return new ApiError(400, "invalid_request", message);
}

async function realDirectoryOf(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw invalidDirectory(
        `Space directory does not exist on the bb server's machine: ${path}`,
      );
    }
    throw error;
  }
}

async function hasGitEntry(directory: string): Promise<boolean> {
  try {
    await lstat(join(directory, ".git"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export async function validateSpaceDirectoryRoot(
  value: string,
): Promise<string> {
  const expanded = value.startsWith("~/")
    ? join(homedir(), value.slice(2))
    : value;
  if (!isAbsolute(expanded)) {
    throw invalidDirectory(
      `Space directory must be an absolute path or start with ~/: ${value}`,
    );
  }
  const real = await realDirectoryOf(expanded);
  if (!(await stat(real)).isDirectory()) {
    throw invalidDirectory(`Space directory is not a directory: ${real}`);
  }
  for (let level = real; ; level = dirname(level)) {
    if (await hasGitEntry(level)) {
      throw invalidDirectory(
        `Space directory is inside the git work tree ${level}. Choose a directory outside any repository.`,
      );
    }
    if (dirname(level) === level) {
      break;
    }
  }
  return real;
}
