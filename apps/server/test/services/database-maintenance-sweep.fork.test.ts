import { describe, expect, it } from "vitest";
import {
  createProject,
  createThread,
  type DbConnection,
  noopNotifier,
  startWalCheckpointer,
  upsertHost,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import type { ServerLogger } from "../../src/types.js";
import { runDatabaseMaintenanceSweep } from "../../src/services/system/periodic-sweeps.js";

const FREELIST_ROW_COUNT = 1_200;

function markDatabaseBusy(db: DbConnection): void {
  const host = upsertHost(db, noopNotifier, {
    name: "maintenance-host",
  });
  const { project } = createProject(db, noopNotifier, {
    name: "maintenance-project",
    source: { type: "local_path", hostId: host.id, path: "/tmp/project" },
  });
  createThread(db, noopNotifier, {
    projectId: project.id,
    providerId: "codex",
    status: "active",
  });
}

function buildFreelist(db: DbConnection): void {
  db.$client.exec(
    "CREATE TABLE scratch_blobs (id INTEGER PRIMARY KEY, blob TEXT)",
  );
  const insert = db.$client.prepare(
    "INSERT INTO scratch_blobs (blob) VALUES (?)",
  );
  const blob = "x".repeat(8 * 1024);
  const insertMany = db.$client.transaction((count: number) => {
    for (let index = 0; index < count; index += 1) {
      insert.run(blob);
    }
  });
  insertMany(FREELIST_ROW_COUNT);
  db.$client.exec("DELETE FROM scratch_blobs");
}

function setupBusyDatabaseWithFreelist() {
  const db = createMigratedConnection();
  markDatabaseBusy(db);
  buildFreelist(db);

  return { db };
}

async function runSweepWithCheckpointer(
  db: DbConnection,
  logger: ServerLogger,
): Promise<void> {
  const walCheckpointer = startWalCheckpointer({ logger });
  walCheckpointer.attach(db.$client);
  try {
    await runDatabaseMaintenanceSweep({ db, logger, walCheckpointer });
  } finally {
    await walCheckpointer.stop();
  }
}
describe("runDatabaseMaintenanceSweep", () => {
  it("logs a non-busy failure on a later chunk as failed, not stopped early", async () => {
    const { db } = setupBusyDatabaseWithFreelist();
    const warnings: Array<{ fields: unknown; message: string }> = [];
    const infoMessages: string[] = [];
    const logger: ServerLogger = {
      debug(): void {},
      error(): void {},
      info(_fields: unknown, message?: string): void {
        infoMessages.push(message ?? "");
      },
      warn(fields: unknown, message?: string): void {
        warnings.push({ fields, message: message ?? "" });
      },
    };
    try {
      setImmediate(() => {
        db.$client.close();
      });

      await runSweepWithCheckpointer(db, logger);

      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toBe("Incremental database vacuum failed");
      expect(warnings[0]?.fields).toMatchObject({
        err: expect.objectContaining({
          message: "The database connection is not open",
        }),
      });
      expect(warnings[0]?.fields).not.toMatchObject({
        err: { code: expect.stringMatching(/^SQLITE_BUSY/u) },
      });
      expect(infoMessages).toEqual([]);
    } finally {
      if (db.$client.open) {
        db.$client.close();
      }
    }
  });
});
