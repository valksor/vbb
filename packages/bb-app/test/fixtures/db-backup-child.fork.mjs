import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createConnection, migrate } from "../../../db/src/index.ts";
import { backupBeforeMigrate } from "../../../db/src/migrate-backup.fork.ts";
import { FORK_ONLY_PUBLIC_MIGRATIONS } from "../../../db/src/migrate.fork.ts";

const [dataDir, portText, launchId, megabytesText] = process.argv.slice(2);
if (
  dataDir === undefined ||
  portText === undefined ||
  launchId === undefined ||
  megabytesText === undefined
) {
  throw new Error("usage: <dataDir> <port> <launchId> <megabytes>");
}
const dbPackage = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "db",
);

const db = createConnection(join(dataDir, "bb.db"));
migrate(db);
db.$client
  .prepare("DELETE FROM __drizzle_migrations WHERE created_at = ?")
  .run(FORK_ONLY_PUBLIC_MIGRATIONS.at(-1)?.createdAt);
db.$client.exec("CREATE TABLE big (payload BLOB)");
db.$client.exec(
  `WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM c WHERE x < ${Number(megabytesText)}) INSERT INTO big SELECT zeroblob(1048576) FROM c`,
);
const handle = backupBeforeMigrate(db, {
  forkMigrationsFolder: join(dbPackage, "drizzle-fork"),
  migrationsFolder: join(dbPackage, "drizzle"),
});
handle.complete();

createServer((_request, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ ok: true, launchId, product: "vbb" }));
}).listen(Number(portText), "127.0.0.1");
