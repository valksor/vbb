import type Database from "better-sqlite3";

export interface ColdArchiveReference {
  dataVersion: number;
  digest: string;
  firstSequence: number;
  formatVersion: number;
  lastSequence: number;
  maxLineBytes: number | null;
  relativePath: string;
  rowCount: number;
  threadId: string;
  uncompressedBytes: number;
}

const COLD_ARCHIVE_REFERENCES_SQL = `
  SELECT
    thread_id AS threadId,
    relative_path AS relativePath,
    digest,
    uncompressed_bytes AS uncompressedBytes,
    format_version AS formatVersion,
    data_version AS dataVersion,
    first_sequence AS firstSequence,
    last_sequence AS lastSequence,
    max_line_bytes AS maxLineBytes,
    row_count AS rowCount
  FROM cold_thread_archives
  WHERE relative_path IS NOT NULL
  ORDER BY thread_id
`;

export function readColdArchiveReferences(
  client: Database.Database,
): ColdArchiveReference[] {
  const table = client
    .prepare<[string], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get("cold_thread_archives");
  if (table === undefined) {
    return [];
  }
  return client
    .prepare<[], ColdArchiveReference>(COLD_ARCHIVE_REFERENCES_SQL)
    .all();
}
