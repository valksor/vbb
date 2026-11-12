import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { formatBrandStateDir } from "@bb/config/brand";
import {
  BUILTIN_SKILLS_DIRECTORY_NAME,
  copyBuiltinSkills,
} from "./builtin-skills-copy.js";

const SOURCE_BUILTIN_SKILLS_SUFFIX = path.join("plugins", "bb-guide", "skills");

interface ResolveServedBuiltinSkillsRootArgs {
  dataDir: string;
  skillsRootPath: string;
}

function isSourceBuiltinSkillsRoot(skillsRootPath: string): boolean {
  const normalized = path.resolve(skillsRootPath);
  return normalized.endsWith(`${path.sep}${SOURCE_BUILTIN_SKILLS_SUFFIX}`);
}

export async function resolveServedBuiltinSkillsRoot(
  args: ResolveServedBuiltinSkillsRootArgs,
): Promise<string> {
  if (!isSourceBuiltinSkillsRoot(args.skillsRootPath)) {
    return args.skillsRootPath;
  }
  const stateDir = formatBrandStateDir(args.dataDir);
  const targetPath = path.join(stateDir, BUILTIN_SKILLS_DIRECTORY_NAME);
  const suffix = `${process.pid}-${Date.now()}`;
  const stagingPath = path.join(
    stateDir,
    `${BUILTIN_SKILLS_DIRECTORY_NAME}.tmp-${suffix}`,
  );
  const previousPath = path.join(
    stateDir,
    `${BUILTIN_SKILLS_DIRECTORY_NAME}.old-${suffix}`,
  );
  let previousMoved = false;
  try {
    await mkdir(stateDir, { recursive: true });
    await copyBuiltinSkills({
      skillsRootPath: args.skillsRootPath,
      targetPath: stagingPath,
    });
    try {
      await rename(targetPath, previousPath);
      previousMoved = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    await rename(stagingPath, targetPath);
  } catch (error) {
    if (previousMoved) {
      await rename(previousPath, targetPath).catch(() => undefined);
    }
    await rm(stagingPath, { force: true, recursive: true }).catch(
      () => undefined,
    );
    throw new Error(
      `Failed to write the rewritten built-in skills copy at ${targetPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  await rm(previousPath, { force: true, recursive: true }).catch(
    () => undefined,
  );
  return targetPath;
}
