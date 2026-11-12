import { readMigrationFiles } from "drizzle-orm/migrator";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DbConnection } from "../../src/connection.js";

const fixturesDir = dirname(fileURLToPath(import.meta.url));
const publicMigrationsFolder = resolve(fixturesDir, "../../drizzle");
const forkMigrationsFolder = resolve(fixturesDir, "../../drizzle-fork");
const publicSuffixTags = [
  "0155_chubby_sauron",
  "0156_broken_lockheed",
  "0157_thread_checkout_promotion",
  "0158_sudden_goliath",
] as const;

function readPublicJournalTags(): string[] {
  const journal: { entries: { tag: string }[] } = JSON.parse(
    readFileSync(resolve(publicMigrationsFolder, "meta/_journal.json"), "utf8"),
  );
  return journal.entries.map((entry) => entry.tag);
}

export const publicSuffixStartIndex = readPublicJournalTags().indexOf(
  publicSuffixTags[0],
);
const fullPublicPrefixLength = publicSuffixStartIndex;

export function publicSuffixIdentities(): {
  createdAt: number;
  hash: string;
}[] {
  const tags = readPublicJournalTags();
  return publicSuffixTags.map((tag) => {
    const index = tags.indexOf(tag);
    if (index < 0) throw new Error(`Missing public migration ${tag}`);
    return publicMigrationIdentity(index);
  });
}

export function importedUpstreamIdentities(): {
  createdAt: number;
  hash: string;
}[] {
  const tags = readPublicJournalTags();
  const lastSuffixTag = publicSuffixTags.at(-1)!;
  const lastSuffixIndex = tags.indexOf(lastSuffixTag);
  if (lastSuffixIndex < 0) {
    throw new Error(`Missing public migration ${lastSuffixTag}`);
  }
  return tags
    .flatMap((_tag, index) =>
      index > lastSuffixIndex ? [publicMigrationIdentity(index)] : [],
    )
    .sort((left, right) => left.createdAt - right.createdAt);
}

export function publicMigrationIdentity(index: number): {
  createdAt: number;
  hash: string;
} {
  const migration = readMigrationFiles({
    migrationsFolder: publicMigrationsFolder,
  })[index];
  if (migration === undefined) {
    throw new Error("Invalid public migration index");
  }
  return { createdAt: migration.folderMillis, hash: migration.hash };
}

export function applyPublicHistory(
  db: DbConnection,
  startIndex: number,
  endIndex: number,
  omittedLedgerCreatedAt?: number,
  omittedSqlCreatedAt?: number,
): void {
  const publicMigrations = readMigrationFiles({
    migrationsFolder: publicMigrationsFolder,
  });
  if (
    startIndex < 0 ||
    endIndex < startIndex ||
    endIndex > publicMigrations.length
  ) {
    throw new Error("Invalid public migration history range");
  }
  for (const migration of publicMigrations.slice(startIndex, endIndex)) {
    if (migration.folderMillis !== omittedSqlCreatedAt) {
      for (const statement of migration.sql) db.$client.exec(statement);
    }
    if (migration.folderMillis !== omittedLedgerCreatedAt) {
      db.$client
        .prepare(
          "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
        )
        .run(migration.hash, migration.folderMillis);
    }
  }
}

export function createForkHistory(
  db: DbConnection,
  forkPrefixLength: number,
  publicPrefixLength = fullPublicPrefixLength,
): void {
  if (
    forkPrefixLength < 0 ||
    forkPrefixLength > 5 ||
    publicPrefixLength < 0 ||
    publicPrefixLength > fullPublicPrefixLength
  ) {
    throw new Error("Invalid fork migration prefix length");
  }
  const publicMigrations = readMigrationFiles({
    migrationsFolder: publicMigrationsFolder,
  });
  const forkMigrations = readMigrationFiles({
    migrationsFolder: forkMigrationsFolder,
  });
  if (
    publicMigrations.length < fullPublicPrefixLength ||
    forkMigrations.length !== 5
  ) {
    throw new Error("Historical migration fixture files are incomplete");
  }
  db.$client.exec(`
    CREATE TABLE __drizzle_migrations (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at numeric
    );
    CREATE TEMP TABLE bb_migration_existing_installation (existing INTEGER NOT NULL);
    INSERT INTO bb_migration_existing_installation (existing) VALUES (1);
    CREATE TEMP TABLE bb_migration_local_host (id TEXT PRIMARY KEY);
    CREATE TEMP TABLE bb_migration_queued_message_groups (
      id TEXT PRIMARY KEY,
      group_with_next INTEGER NOT NULL
    );
  `);
  applyPublicHistory(db, 0, publicPrefixLength);
  if (forkPrefixLength === 0) return;
  db.$client.exec(`
    CREATE TABLE __bb_fork_migrations (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at numeric
    );
  `);
  for (const migration of forkMigrations.slice(0, forkPrefixLength)) {
    for (const statement of migration.sql) db.$client.exec(statement);
    db.$client
      .prepare(
        "INSERT INTO __bb_fork_migrations (hash, created_at) VALUES (?, ?)",
      )
      .run(migration.hash, migration.folderMillis);
  }
}
