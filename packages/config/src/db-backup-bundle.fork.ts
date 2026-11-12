import { z } from "zod";

export const DB_BACKUP_BUNDLE_FORMAT = "bb-db-backup-bundle";
export const DB_BACKUP_BUNDLE_VERSION = 1;
export const DB_BACKUP_BUNDLE_MANIFEST_NAME = "manifest.json";
export const DB_BACKUP_BUNDLE_DATABASE_PATH = "bb.db";
export const DB_BACKUP_BUNDLE_COLD_HISTORY_DIR = "cold-history";

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/u;

function isSafeBundleSegments(segments: readonly string[]): boolean {
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      !segment.includes("\\") &&
      !CONTROL_CHARACTER_PATTERN.test(segment),
  );
}

export function isDbBackupBundleFilePath(path: string): boolean {
  if (path === DB_BACKUP_BUNDLE_DATABASE_PATH) {
    return true;
  }
  const segments = path.split("/");
  return (
    segments.length === 3 &&
    segments[0] === DB_BACKUP_BUNDLE_COLD_HISTORY_DIR &&
    isSafeBundleSegments(segments)
  );
}

const bundleFileSchema = z
  .object({
    path: z.string().refine(isDbBackupBundleFilePath, {
      message:
        "Expected bb.db or a cold-history/<thread>/<file> path inside the bundle",
    }),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    size: z.number().int().nonnegative(),
  })
  .strict();
export type DbBackupBundleFile = z.infer<typeof bundleFileSchema>;

export const DB_BACKUP_COLD_FILE_GAP_REASONS = [
  "missing",
  "not_regular_file",
  "digest_mismatch",
] as const;
export type DbBackupColdFileGapReason =
  (typeof DB_BACKUP_COLD_FILE_GAP_REASONS)[number];

const missingColdFileSchema = z
  .object({
    path: z
      .string()
      .refine(
        (path) =>
          path !== DB_BACKUP_BUNDLE_DATABASE_PATH &&
          isDbBackupBundleFilePath(path),
        { message: "Expected a cold-history/<thread>/<file> path" },
      ),
    reason: z.enum(DB_BACKUP_COLD_FILE_GAP_REASONS),
    threadId: z.string().min(1),
  })
  .strict();
export type DbBackupMissingColdFile = z.infer<typeof missingColdFileSchema>;

export const dbBackupBundleManifestSchema = z
  .object({
    createdAt: z.iso.datetime(),
    files: z.array(bundleFileSchema),
    format: z.literal(DB_BACKUP_BUNDLE_FORMAT),
    migrationTag: z.string().min(1),
    missingColdFiles: z.array(missingColdFileSchema).default([]),
    version: z.literal(DB_BACKUP_BUNDLE_VERSION),
  })
  .strict()
  .superRefine((manifest, context) => {
    const paths = manifest.files.map((file) => file.path);
    for (const missing of manifest.missingColdFiles) {
      if (paths.includes(missing.path)) {
        context.addIssue({
          code: "custom",
          message: `Bundle manifest lists ${missing.path} as both present and missing`,
          path: ["missingColdFiles"],
        });
      }
    }
    if (new Set(paths).size !== paths.length) {
      context.addIssue({
        code: "custom",
        message: "Bundle manifest lists a file twice",
        path: ["files"],
      });
    }
    if (!paths.includes(DB_BACKUP_BUNDLE_DATABASE_PATH)) {
      context.addIssue({
        code: "custom",
        message: "Bundle manifest does not list bb.db",
        path: ["files"],
      });
    }
  });
export type DbBackupBundleManifest = z.infer<
  typeof dbBackupBundleManifestSchema
>;

export function parseDbBackupBundleManifest(
  value: unknown,
): DbBackupBundleManifest {
  const parsed = dbBackupBundleManifestSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `Database backup bundle manifest is invalid: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}
