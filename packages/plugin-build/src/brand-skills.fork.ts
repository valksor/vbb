import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { rewriteBrandText } from "@bb/domain/brand-text";

async function listEntries(root: string) {
  try {
    return await readdir(root, { recursive: true, withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return [];
    throw error;
  }
}

export async function rewriteBrandSkillTree(root: string): Promise<void> {
  for (const entry of await listEntries(root)) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const filePath = path.join(entry.parentPath, entry.name);
    const original = await readFile(filePath, "utf8");
    const rewritten = rewriteBrandText(original);
    if (rewritten !== original) await writeFile(filePath, rewritten);
  }
}
