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
  if (!isSinglePathSegment(args.spaceId)) {
    throw new SpaceDirectoryPathError(
      `Space id must be a single path segment: ${args.spaceId}`,
    );
  }
  if (!SPACE_ID_PATTERN.test(args.spaceId)) {
    throw new SpaceDirectoryPathError(
      `Space id has an invalid format: ${args.spaceId}`,
    );
  }
  const spacesRoot = path.resolve(args.rootDataDir, SPACES_DIR_NAME);
  const target = path.resolve(spacesRoot, args.spaceId);
  if (path.dirname(target) !== spacesRoot) {
    throw new SpaceDirectoryPathError(
      `Space directory resolves outside the spaces root: ${args.spaceId}`,
    );
  }
  return target;
}
