import { constants as fsConstants } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  ARTIFACT_PACKAGE_NAME,
  rewritePackageJsonForArtifact,
} from "../install/bb-app-artifact.fork.js";

const packageJsonRecordSchema = z.record(z.string(), z.unknown());

export async function withArtifactNamedRoot<T>(args: {
  cacheDir: string;
  root: string;
  run: (packRoot: string) => Promise<T>;
}): Promise<T> {
  const packageJson = packageJsonRecordSchema.parse(
    JSON.parse(await readFile(join(args.root, "package.json"), "utf8")),
  );
  if (packageJson.name === ARTIFACT_PACKAGE_NAME) {
    return args.run(args.root);
  }
  const packRoot = await mkdtemp(join(args.cacheDir, "full-pack-"));
  try {
    await cp(args.root, packRoot, {
      filter: (source) => !/(?:^|[\\/])node_modules$/u.test(source),
      mode: fsConstants.COPYFILE_FICLONE,
      recursive: true,
    });
    await writeFile(
      join(packRoot, "package.json"),
      `${JSON.stringify(rewritePackageJsonForArtifact(packageJson), null, 2)}\n`,
    );
    return await args.run(packRoot);
  } finally {
    await rm(packRoot, { force: true, recursive: true });
  }
}
