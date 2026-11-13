import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { formatBrandStateDir } from "./brand.fork.js";

export const LETTLAND_SEED_REPOSITORY_URL =
  "https://github.com/lettland/bb-plugins.git";
export const LETTLAND_SEED_STATE_FILE_NAME = "lettland-seed.json";
export const LETTLAND_SEED_SCHEMA_VERSION = 1;

const pluginNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/u);
const commitShaSchema = z.string().regex(/^[0-9a-f]{40}$/u);

export const lettlandSeedListSchema = z
  .object({
    plugins: z
      .array(pluginNameSchema)
      .min(1)
      .refine((names) => new Set(names).size === names.length, {
        message: "plugin names must be unique",
      }),
    schemaVersion: z.literal(LETTLAND_SEED_SCHEMA_VERSION),
    ref: z.literal("master"),
  })
  .strict();
export type LettlandSeedList = z.infer<typeof lettlandSeedListSchema>;

const installedRecordSchema = z
  .object({ at: z.string().min(1), sha: commitShaSchema.nullable() })
  .strict();
const bumpingRecordSchema = z
  .object({
    at: z.string().min(1),
    previousEnabled: z.boolean(),
    previousSha: commitShaSchema,
  })
  .strict();
const failedRecordSchema = z
  .object({
    at: z.string().min(1),
    reason: z.string().min(1),
    vbbVersion: z.string().min(1),
  })
  .strict();
const transientFailureSchema = z
  .object({
    count: z.number().int().positive(),
    firstAt: z.string().min(1),
  })
  .strict();

export const lettlandSeedStateSchema = z
  .object({
    bumping: z.record(pluginNameSchema, bumpingRecordSchema).default({}),
    failed: z.record(pluginNameSchema, failedRecordSchema),
    installed: z.record(pluginNameSchema, installedRecordSchema),
    schemaVersion: z.literal(LETTLAND_SEED_SCHEMA_VERSION),
    transientFailures: z.record(pluginNameSchema, transientFailureSchema),
  })
  .strict();
export type LettlandSeedState = z.infer<typeof lettlandSeedStateSchema>;

export const EMPTY_LETTLAND_SEED_STATE: LettlandSeedState = {
  bumping: {},
  failed: {},
  installed: {},
  schemaVersion: LETTLAND_SEED_SCHEMA_VERSION,
  transientFailures: {},
};

export function lettlandSeedSource(ref: LettlandSeedList["ref"]): string {
  return `git:${LETTLAND_SEED_REPOSITORY_URL}@${ref}`;
}

export function formatLettlandSeedStatePath(dataDir: string): string {
  return join(formatBrandStateDir(dataDir), LETTLAND_SEED_STATE_FILE_NAME);
}

export function parseLettlandSeedList(raw: string): LettlandSeedList {
  return lettlandSeedListSchema.parse(JSON.parse(raw));
}

export function parseLettlandSeedState(raw: string): LettlandSeedState {
  return lettlandSeedStateSchema.parse(JSON.parse(raw));
}

export async function readLettlandSeedState(
  dataDir: string,
): Promise<LettlandSeedState> {
  const path = formatLettlandSeedStatePath(dataDir);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return EMPTY_LETTLAND_SEED_STATE;
    }
    throw error;
  }
  try {
    return parseLettlandSeedState(raw);
  } catch (error) {
    throw new Error(
      `${path} is not a valid lettland seed state file: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function writeLettlandSeedState(
  dataDir: string,
  state: LettlandSeedState,
): Promise<void> {
  const path = formatLettlandSeedStatePath(dataDir);
  const body = `${JSON.stringify(lettlandSeedStateSchema.parse(state), null, 2)}\n`;
  const stagingPath = `${path}.${String(process.pid)}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(stagingPath, body, { mode: 0o600 });
    await rename(stagingPath, path);
  } finally {
    await rm(stagingPath, { force: true });
  }
}
