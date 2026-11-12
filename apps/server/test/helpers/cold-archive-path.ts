export function requireArchiveRelativePath(archive: {
  relativePath: string | null;
}): string {
  if (archive.relativePath === null) {
    throw new Error("Expected the cold archive to reference a file.");
  }
  return archive.relativePath;
}
