import type { DbConnection } from "../../src/index.js";
import { publicSuffixIdentities } from "../fixtures/fork-history.fork.js";

const FIRST_FORK_MIGRATION_WHEN = publicSuffixIdentities()[0]!.createdAt;

export function rewindAutoDecideMigration(db: DbConnection): void {
  const columns = db.$client
    .prepare<[], { name: string }>("PRAGMA table_info(projects)")
    .all();
  if (columns.some((entry) => entry.name === "auto_decide")) {
    db.$client.exec("ALTER TABLE projects DROP COLUMN auto_decide");
  }
}

export function rewindSpacesMigration(db: DbConnection): void {
  rewindAutoDecideMigration(db);
  db.$client.pragma("foreign_keys = OFF");
  try {
    db.$client.exec(`
      DROP TABLE IF EXISTS space_projects;
      DROP TABLE IF EXISTS space_thread_summaries;
      DROP TABLE IF EXISTS spaces;
      DROP INDEX IF EXISTS threads_space_archived_deleted_idx;
    `);
    const columns = db.$client
      .prepare<[], { name: string }>("PRAGMA table_info(threads)")
      .all();
    if (columns.some((entry) => entry.name === "space_id")) {
      db.$client.exec("ALTER TABLE threads DROP COLUMN space_id");
    }
  } finally {
    db.$client.pragma("foreign_keys = ON");
  }
}

export function rewindForkMigrationSuffix(db: DbConnection): void {
  rewindSpacesMigration(db);
  db.$client.pragma("foreign_keys = OFF");
  try {
    db.$client.exec(`
      DROP TABLE IF EXISTS cold_archive_obsolete_files;
      DROP TABLE IF EXISTS cold_thread_archives;
      DROP TABLE IF EXISTS work_quiesce_resolutions;
      DROP TABLE IF EXISTS work_quiesce;
      DROP TABLE IF EXISTS work_admissions;
      DROP TABLE IF EXISTS branch_promotions;
      DROP TABLE IF EXISTS thread_spend_daily;
      DROP TABLE IF EXISTS thread_spend_cursor;
      DROP TABLE IF EXISTS spend_prices;
      DROP TABLE IF EXISTS thread_execution_reports;
    `);
    for (const [table, column] of [
      ["environments", "adopted_from_status"],
      ["threads", "worktree_promotion"],
      ["threads", "promotion_target"],
    ]) {
      const columns = db.$client
        .prepare<[], { name: string }>(`PRAGMA table_info(${table})`)
        .all();
      if (columns.some((entry) => entry.name === column)) {
        db.$client.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      }
    }
    db.$client
      .prepare("DELETE FROM __drizzle_migrations WHERE created_at >= ?")
      .run(FIRST_FORK_MIGRATION_WHEN);
  } finally {
    db.$client.pragma("foreign_keys = ON");
  }
}
