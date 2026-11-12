import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createConnection } from "../../src/index.ts";
import { backupBeforeMigrate } from "../../src/migrate-backup.fork.ts";

const [dataDir] = process.argv.slice(2);
if (dataDir === undefined) {
  throw new Error("usage: <dataDir>");
}
const dbPackage = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const db = createConnection(join(dataDir, "bb.db"));
backupBeforeMigrate(db, {
  forkMigrationsFolder: join(dbPackage, "drizzle-fork"),
  migrationsFolder: join(dbPackage, "drizzle"),
}).complete();
