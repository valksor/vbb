import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { formatDbBackupsDir } from "@bb/config/db-backups";
import { makeTempDir } from "@bb/test-helpers";
import { describe, expect, it } from "vitest";
import { deleteOldServerCopy, type ServerMovedFile } from "../src/index.js";

function movedFile(oldCopyEntries: string[]): ServerMovedFile {
  return {
    version: 1,
    moveId: "move-1",
    movedAt: 1_757_000_000_000,
    fromHostId: "host-old",
    toHostId: "host-new",
    toHostName: "desktop",
    serverUrl: "https://bb.example",
    mode: "connect",
    connectHandle: "sawyer",
    oldCopyEntries,
  };
}

async function exists(target: string): Promise<boolean> {
  return stat(target).then(
    () => true,
    () => false,
  );
}

describe("deleting the old server copy", () => {
  it("also deletes the database backups, and leaves the rest of the vbb state alone", async () => {
    const dataDir = await makeTempDir("vbb-old-copy-");
    await writeFile(path.join(dataDir, "bb.db"), "database");
    const backups = formatDbBackupsDir(dataDir);
    await mkdir(backups, { recursive: true });
    await writeFile(path.join(backups, "bb-pre-vbb-20260101T000000Z.db"), "x");
    await writeFile(path.join(backups, "bb-20260101T000000Z-0158_tag.db"), "x");
    await writeFile(path.join(backups, "in-progress.json"), "{}");
    const stateDir = path.dirname(backups);
    await writeFile(path.join(stateDir, "host-daemon.json"), "{}");

    const result = await deleteOldServerCopy(dataDir, movedFile(["bb.db"]));

    expect(result.deletedEntries).toEqual(["bb.db"]);
    expect(await exists(path.join(dataDir, "bb.db"))).toBe(false);
    expect(await exists(backups)).toBe(false);
    expect(await readdir(stateDir)).toEqual(["host-daemon.json"]);
  });

  it("also deletes the restore rollback and staging copies, and leaves other directories alone", async () => {
    const dataDir = await makeTempDir("vbb-old-copy-");
    await writeFile(path.join(dataDir, "bb.db"), "database");
    for (const name of [
      "db-restore-rollback-20260101T000000Z-abc123",
      "db-restore-staging-20260101T000000Z-abc123",
    ]) {
      await mkdir(path.join(dataDir, name, "cold-history"), {
        recursive: true,
      });
      await writeFile(path.join(dataDir, name, "bb.db"), "previous database");
    }
    await mkdir(path.join(dataDir, "attachments"), { recursive: true });

    await deleteOldServerCopy(dataDir, movedFile(["bb.db"]));

    expect(await readdir(dataDir)).toEqual([
      "attachments",
      "server-moved.json",
    ]);
  });

  it("succeeds when there are no database backups", async () => {
    const dataDir = await makeTempDir("vbb-old-copy-");
    await writeFile(path.join(dataDir, "bb.db"), "database");

    const result = await deleteOldServerCopy(dataDir, movedFile(["bb.db"]));

    expect(result.deleted).toBe(true);
    expect(await exists(path.join(dataDir, "bb.db"))).toBe(false);
  });

  it("still refuses to delete the vbb state directory itself", async () => {
    const dataDir = await makeTempDir("vbb-old-copy-");
    const stateDir = path.dirname(formatDbBackupsDir(dataDir));
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "vbb-runtime.json"), "{}");
    const skipped: string[] = [];

    await deleteOldServerCopy(
      dataDir,
      movedFile([path.basename(stateDir)]),
      (entry) => skipped.push(entry),
    );

    expect(skipped).toEqual([path.basename(stateDir)]);
    expect(await exists(path.join(stateDir, "vbb-runtime.json"))).toBe(true);
  });
});
