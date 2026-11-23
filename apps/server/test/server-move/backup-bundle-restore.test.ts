import { existsSync, readFileSync } from "node:fs";
import { readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { listDbBackups } from "@bb/config/db-backups";
import { restoreDbBackup } from "@bb/config/db-backup-restore";
import { createConnection, migrate } from "@bb/db";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeDataDir,
  coldPath,
  createSourceFixture,
  moveThread,
  openDataDir,
  readEvents,
  restoreHistory,
  runColdDataDirCleanups,
  seedThread,
} from "../helpers/cold-data-dir.js";

afterEach(async () => {
  await runColdDataDirCleanups();
});

describe("migration backup bundle restore", () => {
  it("restores the database and cold files together so every cold thread's history reads", async () => {
    const source = await createSourceFixture();
    const hotId = seedThread(source, "hot");
    const coldIds = [seedThread(source, "cold-a"), seedThread(source, "cold-b")];
    const baselines = new Map(
      [hotId, ...coldIds].map((id) => [id, readEvents(source.db, id)]),
    );
    for (const id of coldIds) {
      await moveThread(source.service, id);
    }
    const coldFiles = coldIds.map((id) => coldPath(source.db, id));
    source.db.$client.exec(
      "ALTER TABLE projects DROP COLUMN auto_decide; DROP INDEX threads_space_archived_deleted_idx; ALTER TABLE threads DROP COLUMN space_id; DROP TABLE space_projects; DROP TABLE space_thread_summaries; DROP TABLE spaces; DROP TABLE thread_run_states; DROP TABLE thread_turn_requests; ALTER TABLE hosts DROP COLUMN teardown_blocked_by_environment_id; ALTER TABLE hosts ADD COLUMN suspend_retry_at integer; ALTER TABLE plugin_marketplaces DROP COLUMN enabled; ALTER TABLE environments DROP COLUMN held_by; ALTER TABLE environments DROP COLUMN create_pending; DROP INDEX IF EXISTS queued_thread_messages_recheck_idx; ALTER TABLE queued_thread_messages DROP COLUMN recheck_at; DROP INDEX IF EXISTS threads_fork_history_copy_idx; DROP INDEX IF EXISTS threads_search_order_idx; DROP INDEX IF EXISTS environments_path_idx;",
    );
    const journal = JSON.parse(
      readFileSync(
        join(
          import.meta.dirname,
          "../../../../packages/db/drizzle/meta/_journal.json",
        ),
        "utf8",
      ),
    ) as { entries: { tag: string; when: number }[] };
    const moveAttempts = journal.entries.find(
      (entry) => entry.tag === "0163_cold_move_attempts",
    );
    expect(moveAttempts).toBeDefined();
    source.db.$client
      .prepare("DELETE FROM __drizzle_migrations WHERE created_at >= ?")
      .run(moveAttempts!.when);
    source.db.$client.exec(
      "ALTER TABLE cold_thread_archives DROP COLUMN move_attempts",
    );

    migrate(source.db);

    const [bundle] = listDbBackups(source.dataDir);
    expect(bundle).toMatchObject({ format: "bundle", kind: "pinned" });
    expect(
      (await readdir(join(bundle?.path ?? "", "cold-history", coldIds[0] ?? ""))).length,
    ).toBe(1);
    await closeDataDir(source);
    await rm(join(source.dataDir, "cold-history"), {
      force: true,
      recursive: true,
    });
    await writeFile(join(source.dataDir, "bb.db"), Buffer.alloc(8192, 3));
    await rm(join(source.dataDir, "bb.db-wal"), { force: true });
    await rm(join(source.dataDir, "bb.db-shm"), { force: true });

    const result = await restoreDbBackup(source.dataDir, bundle?.name ?? "");

    expect(result).toMatchObject({ coldFileCount: 2, format: "bundle" });
    for (const file of coldFiles) {
      expect(existsSync(join(source.dataDir, file))).toBe(true);
    }
    const restoredConnection = createConnection(join(source.dataDir, "bb.db"));
    migrate(restoredConnection);
    restoredConnection.$client.close();
    const restored = await openDataDir(source.dataDir);
    expect(readEvents(restored.db, hotId)).toEqual(baselines.get(hotId));
    for (const id of coldIds) {
      await expect(restoreHistory(restored.service, id)).resolves.toEqual({
        state: "ready",
      });
      expect(readEvents(restored.db, id)).toEqual(baselines.get(id));
    }
  });
});
