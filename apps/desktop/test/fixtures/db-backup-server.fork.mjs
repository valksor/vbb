import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultAppSettings,
  defaultAppTheme,
  defaultExperiments,
  defaultFeatureFlags,
} from "@bb/domain";
import { systemConfigResponseSchema } from "@bb/server-contract";
import { createConnection, migrate } from "../../../../packages/db/src/index.ts";
import { backupBeforeMigrate } from "../../../../packages/db/src/migrate-backup.fork.ts";
import { FORK_ONLY_PUBLIC_MIGRATIONS } from "../../../../packages/db/src/migrate.fork.ts";

const [dataDir, portText, megabytesText] = process.argv.slice(2);
if (
  dataDir === undefined ||
  portText === undefined ||
  megabytesText === undefined
) {
  throw new Error("usage: <dataDir> <port> <megabytes>");
}
const dbPackage = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "packages",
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

const serverUrl = `http://127.0.0.1:${portText}`;
const systemConfig = systemConfigResponseSchema.parse({
  serverAccess: {
    providers: [],
    defaultProviderId: "direct",
    effectiveUrl: null,
    urlSource: null,
  },
  generalSettings: defaultAppSettings,
  keybindings: [],
  defaultKeybindings: [],
  keybindingOverrides: [],
  experiments: defaultExperiments,
  performanceDiagnosticsAvailable: false,
  appearance: defaultAppTheme,
  customThemes: [],
  pluginThemes: [],
  featureFlags: defaultFeatureFlags,
  hostDaemonPort: 38887,
  localHelperPorts: [],
  serverUrl,
  primaryHostId: null,
  primaryHostPlatform: null,
  voiceTranscriptionEnabled: false,
  telemetryAvailable: false,
  dataDir,
});

createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  if (request.url === "/health") {
    response.end(JSON.stringify({ ok: true, product: "vbb" }));
  } else if (request.url === "/api/v1/system/config") {
    response.end(JSON.stringify(systemConfig));
  } else {
    response.writeHead(404);
    response.end("{}");
  }
}).listen(Number(portText), "127.0.0.1");
