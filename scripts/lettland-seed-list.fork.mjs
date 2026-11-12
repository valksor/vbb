import { readFile } from "node:fs/promises";
import path from "node:path";
import { tsImport } from "tsx/esm/api";

export const LETTLAND_SEED_LIST_RELATIVE_PATH =
  "plugins/lettland-seed.fork.json";
const SEED_PARSER_RELATIVE_PATH = "packages/config/src/lettland-seed.fork.ts";

export async function readLettlandSeedList(
  repoRoot,
  listFile = path.join(repoRoot, LETTLAND_SEED_LIST_RELATIVE_PATH),
) {
  const parser = await tsImport(
    path.join(repoRoot, SEED_PARSER_RELATIVE_PATH),
    import.meta.url,
  );
  const list = parser.parseLettlandSeedList(await readFile(listFile, "utf8"));
  return {
    names: list.plugins,
    sha: list.sha,
    source: parser.lettlandSeedSource(list.sha),
  };
}
