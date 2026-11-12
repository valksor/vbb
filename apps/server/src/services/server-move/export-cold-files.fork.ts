import Database from "better-sqlite3";
import { lstat } from "node:fs/promises";
import { readColdArchiveReferences, type ColdArchiveReference } from "@bb/db";
import {
  ServerArchiveError,
  type ServerArchiveSourceFile,
} from "@bb/server-archive";
import { readColdArchive } from "../threads/cold-storage-format.js";
import {
  assertColdParentContained,
  resolveColdArchivePath,
} from "../threads/cold-storage-restore.js";

async function verifyReferencedColdFile(
  dataDir: string,
  reference: ColdArchiveReference,
): Promise<ServerArchiveSourceFile> {
  const failure = (reason: string): ServerArchiveError =>
    new ServerArchiveError(
      "corrupt",
      `Cold history file ${reference.relativePath} for thread ${reference.threadId} ${reason}`,
    );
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
      throw failure("is missing");
    }
    throw error;
  }
  if (!stats.isFile()) {
    throw failure("is not a regular file");
  }
  try {
    await readColdArchive({
      metadata: {
        dataVersion: reference.dataVersion,
        digest: reference.digest,
        firstSequence: reference.firstSequence,
        formatVersion: reference.formatVersion,
        lastSequence: reference.lastSequence,
        maxLineBytes: reference.maxLineBytes,
        rowCount: reference.rowCount,
        threadId: reference.threadId,
        uncompressedBytes: reference.uncompressedBytes,
      },
      path: sourcePath,
      sink: () => undefined,
    });
  } catch (error) {
    throw new ServerArchiveError(
      "corrupt",
      `Cold history file ${reference.relativePath} for thread ${reference.threadId} does not match its recorded digest: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return { archivePath: reference.relativePath, sourcePath };
}

export async function collectReferencedColdFiles(args: {
  dataDir: string;
  snapshotDatabasePath: string;
}): Promise<ServerArchiveSourceFile[]> {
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
  const files: ServerArchiveSourceFile[] = [];
  for (const reference of references) {
    files.push(await verifyReferencedColdFile(args.dataDir, reference));
  }
  return files;
}
