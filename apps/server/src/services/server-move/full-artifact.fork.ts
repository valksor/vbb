import { constants as fsConstants } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  ARTIFACT_LICENSE_FILES,
  ARTIFACT_PACKAGE_NAME,
  rewritePackageJsonForArtifact,
} from "../install/bb-app-artifact.fork.js";

const packageJsonRecordSchema = z.record(z.string(), z.unknown());
const filesSchema = z.array(z.string());

function filesWithLicenseFiles(files: unknown): string[] | null {
  const parsed = filesSchema.safeParse(files);
  if (!parsed.success) return null;
  const missing = ARTIFACT_LICENSE_FILES.filter(
    (name) => !parsed.data.includes(name),
  );
  if (missing.length === 0) return null;
  const included = parsed.data.filter((entry) => !entry.startsWith("!"));
  const excluded = parsed.data.filter((entry) => entry.startsWith("!"));
  return [...included, ...missing, ...excluded];
}

export async function withArtifactNamedRoot<T>(args: {
  cacheDir: string;
  root: string;
  run: (packRoot: string) => Promise<T>;
}): Promise<T> {
  const packageJson = packageJsonRecordSchema.parse(
    JSON.parse(await readFile(join(args.root, "package.json"), "utf8")),
  );
  const alreadyNamed = packageJson.name === ARTIFACT_PACKAGE_NAME;
  const listed = filesWithLicenseFiles(packageJson.files);
  if (alreadyNamed && listed === null) {
    return args.run(args.root);
  }
  const packRoot = await mkdtemp(join(args.cacheDir, "full-pack-"));
  try {
    await cp(args.root, packRoot, {
      filter: (source) => !/(?:^|[\\/])node_modules$/u.test(source),
      mode: fsConstants.COPYFILE_FICLONE,
      recursive: true,
    });
    const rewritten = alreadyNamed
      ? packageJson
      : rewritePackageJsonForArtifact(packageJson);
    await writeFile(
      join(packRoot, "package.json"),
      `${JSON.stringify(listed === null ? rewritten : { ...rewritten, files: listed }, null, 2)}\n`,
    );
    return await args.run(packRoot);
  } finally {
    await rm(packRoot, { force: true, recursive: true });
  }
}
