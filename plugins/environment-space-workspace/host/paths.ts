import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { SPACE_ID_PATTERN } from "../spaces.js";

export const SPACES_DIR_NAME = "spaces";

export class SpaceDirectoryPathError extends Error {}

function isSinglePathSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    path.basename(value) === value
  );
}

function assertSpaceId(spaceId: string): void {
  if (!isSinglePathSegment(spaceId)) {
    throw new SpaceDirectoryPathError(
      `Space id must be a single path segment: ${spaceId}`,
    );
  }
  if (!SPACE_ID_PATTERN.test(spaceId)) {
    throw new SpaceDirectoryPathError(
      `Space id has an invalid format: ${spaceId}`,
    );
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function assertNotSymbolicLink(target: string): Promise<void> {
  try {
    if ((await lstat(target)).isSymbolicLink()) {
      throw new SpaceDirectoryPathError(
        `Space directory path contains a symbolic link: ${target}`,
      );
    }
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
  }
}

export async function ensureRootedSpaceDirectory(args: {
  directoryRoot: string;
  spaceId: string;
}): Promise<string> {
  assertSpaceId(args.spaceId);
  if (!path.isAbsolute(args.directoryRoot)) {
    throw new SpaceDirectoryPathError(
      `Space directory must be an absolute path: ${args.directoryRoot}`,
    );
  }
  let realRoot: string;
  try {
    realRoot = await realpath(args.directoryRoot);
  } catch (error) {
    if (isMissing(error)) {
      throw new SpaceDirectoryPathError(
        `Space directory ${args.directoryRoot} does not exist on this machine. The directory must exist on the machine that runs the thread.`,
      );
    }
    throw error;
  }
  if (!(await stat(realRoot)).isDirectory()) {
    throw new SpaceDirectoryPathError(
      `Space directory is not a directory: ${realRoot}`,
    );
  }
  const bbDir = path.join(realRoot, ".bb");
  const spacesDir = path.join(bbDir, SPACES_DIR_NAME);
  await assertNotSymbolicLink(bbDir);
  await assertNotSymbolicLink(spacesDir);
  const target = path.join(spacesDir, args.spaceId);
  await mkdir(target, { recursive: true });
  if ((await realpath(target)) !== target) {
    throw new SpaceDirectoryPathError(
      `Space directory resolves outside ${spacesDir}: ${args.spaceId}`,
    );
  }
  return target;
}

export function resolveSpaceDirectory(args: {
  rootDataDir: string;
  spaceId: string;
}): string {
  if (
    typeof args.rootDataDir !== "string" ||
    !path.isAbsolute(args.rootDataDir)
  ) {
    throw new SpaceDirectoryPathError(
      "The host daemon did not provide an absolute data directory. Update the host daemon.",
    );
  }
  assertSpaceId(args.spaceId);
  const spacesRoot = path.resolve(args.rootDataDir, SPACES_DIR_NAME);
  const target = path.resolve(spacesRoot, args.spaceId);
  if (path.dirname(target) !== spacesRoot) {
    throw new SpaceDirectoryPathError(
      `Space directory resolves outside the spaces root: ${args.spaceId}`,
    );
  }
  return target;
}
