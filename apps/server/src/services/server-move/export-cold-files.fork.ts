import Database from "better-sqlite3";
import { constants } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readColdArchiveReferences, type ColdArchiveReference } from "@bb/db";
import {
  ServerArchiveError,
  type ServerArchiveMissingColdFile,
  type ServerArchiveSourceFile,
} from "@bb/server-archive";
import { readColdArchive } from "../threads/cold-storage-format.js";
import {
  assertColdParentContained,
  resolveColdArchivePath,
} from "../threads/cold-storage-restore.js";

const COLD_FILE_RETRY_STEP =
  "Free disk space or fix the file permissions, then run the export again.";

export interface ReferencedColdFiles {
  files: ServerArchiveSourceFile[];
  missing: ServerArchiveMissingColdFile[];
}

type ColdFileOutcome =
  | { file: ServerArchiveSourceFile; kind: "file" }
  | { kind: "gap"; reason: ServerArchiveMissingColdFile["reason"] };

const COPY_CHUNK_BYTES = 1024 * 1024;

async function copyIntoWorkDirectory(
  sourcePath: string,
  copyPath: string,
): Promise<"copied" | "not_regular_file"> {
  const input = await open(
    sourcePath,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    if (!(await input.stat()).isFile()) {
      return "not_regular_file";
    }
    await mkdir(dirname(copyPath), { mode: 0o700, recursive: true });
    const output = await open(copyPath, "wx", 0o600);
    try {
      const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) {
          break;
        }
        await output.write(buffer, 0, bytesRead);
      }
      await output.sync();
    } catch (error) {
      await rm(copyPath, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
  return "copied";
}

async function verifyReferencedColdFile(
  dataDir: string,
  workDir: string,
  reference: ColdArchiveReference,
): Promise<ColdFileOutcome> {
  const sourcePath = resolveColdArchivePath(dataDir, reference.relativePath);
  let stats;
  try {
    await assertColdParentContained(dataDir, sourcePath);
    stats = await lstat(sourcePath);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return { kind: "gap", reason: "missing" };
    }
    throw new ServerArchiveError(
      "corrupt",
      `Cold history file ${reference.relativePath} for thread ${reference.threadId} cannot be read: ${error instanceof Error ? error.message : String(error)}. ${COLD_FILE_RETRY_STEP}`,
      { cause: error },
    );
  }
  if (!stats.isFile()) {
    return { kind: "gap", reason: "not_regular_file" };
  }
  const copyPath = join(workDir, ...reference.relativePath.split("/"));
  try {
    const copied = await copyIntoWorkDirectory(sourcePath, copyPath);
    if (copied === "not_regular_file") {
      return { kind: "gap", reason: "not_regular_file" };
    }
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ELOOP")
    ) {
      return {
        kind: "gap",
        reason: error.code === "ENOENT" ? "missing" : "not_regular_file",
      };
    }
    throw new ServerArchiveError(
      "corrupt",
      `Cold history file ${reference.relativePath} for thread ${reference.threadId} cannot be copied: ${error instanceof Error ? error.message : String(error)}. ${COLD_FILE_RETRY_STEP}`,
      { cause: error },
    );
  }
  const metadata = {
    dataVersion: reference.dataVersion,
    digest: reference.digest,
    firstSequence: reference.firstSequence,
    formatVersion: reference.formatVersion,
    lastSequence: reference.lastSequence,
    maxLineBytes: reference.maxLineBytes,
    rowCount: reference.rowCount,
    threadId: reference.threadId,
    uncompressedBytes: reference.uncompressedBytes,
  };
  const verifies = async (path: string): Promise<boolean> => {
    try {
      await readColdArchive({ metadata, path, sink: () => undefined });
      return true;
    } catch {
      return false;
    }
  };
  if (!(await verifies(copyPath))) {
    await rm(copyPath, { force: true });
    if (await verifies(sourcePath)) {
      throw new ServerArchiveError(
        "corrupt",
        `Cold history file ${reference.relativePath} for thread ${reference.threadId} was damaged while it was copied into the export, but the file in the data directory is intact. ${COLD_FILE_RETRY_STEP}`,
      );
    }
    return { kind: "gap", reason: "digest_mismatch" };
  }
  return {
    file: { archivePath: reference.relativePath, sourcePath: copyPath },
    kind: "file",
  };
}

export async function collectReferencedColdFiles(args: {
  dataDir: string;
  snapshotDatabasePath: string;
  workDir: string;
}): Promise<ReferencedColdFiles> {
  const snapshot = new Database(args.snapshotDatabasePath, {
    fileMustExist: true,
    readonly: true,
  });
  let references: ColdArchiveReference[];
  try {
    references = readColdArchiveReferences(snapshot);
  } finally {
    snapshot.close();
  }
  const collected: ReferencedColdFiles = { files: [], missing: [] };
  for (const reference of references) {
    const outcome = await verifyReferencedColdFile(
      args.dataDir,
      args.workDir,
      reference,
    );
    if (outcome.kind === "file") {
      collected.files.push(outcome.file);
    } else {
      collected.missing.push({
        path: reference.relativePath,
        reason: outcome.reason,
        threadId: reference.threadId,
      });
    }
  }
  return collected;
}
