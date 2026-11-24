import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  coldThreadArchives,
  createConnection,
  createProject,
  events,
  noopNotifier,
  upsertHost,
  type DbConnection,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import { eq } from "drizzle-orm";
import { createColdStorageService } from "../../src/services/threads/cold-storage.js";
import { createArchivedThread } from "./archived-thread.js";

export type TestService = ReturnType<typeof createColdStorageService>;

export interface DataDirFixture {
  dataDir: string;
  db: DbConnection;
  service: TestService;
}

const logger = { warn: () => undefined };
const cleanups: (() => Promise<void>)[] = [];

export async function runColdDataDirCleanups(): Promise<void> {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
}

export function registerColdDataDirCleanup(cleanup: () => Promise<void>): void {
  cleanups.push(cleanup);
}

export async function openDataDir(dataDir: string): Promise<DataDirFixture> {
  const databasePath = join(dataDir, "bb.db");
  const db = createConnection(databasePath);
  const service = createColdStorageService({
    dataDir,
    databasePath,
    db,
    logger,
    notifyHistoryRewritten: () => {},
  });
  cleanups.push(async () => {
    await closeDataDir({ dataDir, db, service });
    await rm(dataDir, { force: true, recursive: true });
  });
  return { dataDir, db, service };
}

const closedServices = new WeakSet<TestService>();

export async function closeDataDir(fixture: DataDirFixture): Promise<void> {
  if (closedServices.has(fixture.service)) {
    return;
  }
  closedServices.add(fixture.service);
  await fixture.service.dispose();
  if (fixture.db.$client.open) {
    fixture.db.$client.close();
  }
}

export async function createSourceFixture(): Promise<
  DataDirFixture & { projectId: string }
> {
  const dataDir = await mkdtemp(join(tmpdir(), "bb-export-cold-"));
  const template = createMigratedConnection();
  try {
    await writeFile(join(dataDir, "bb.db"), template.$client.serialize());
  } finally {
    template.$client.close();
  }
  const fixture = await openDataDir(dataDir);
  const host = upsertHost(fixture.db, noopNotifier, { name: "export host" });
  const { project } = createProject(fixture.db, noopNotifier, {
    name: "export cold",
    source: { hostId: host.id, path: "/tmp/export-cold", type: "local_path" },
  });
  return { ...fixture, projectId: project.id };
}

export function seedThread(
  fixture: DataDirFixture & { projectId: string },
  tag: string,
): string {
  const thread = createArchivedThread(fixture.db, noopNotifier, {
    projectId: fixture.projectId,
    providerId: "provider",
  });
  fixture.db
    .insert(events)
    .values([
      {
        createdAt: 1,
        data: JSON.stringify({ providerThreadId: `${tag}-provider` }),
        environmentId: null,
        id: `${tag}-identity`,
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        providerThreadId: `${tag}-provider`,
        scopeKind: "thread" as const,
        sequence: 1,
        threadId: thread.id,
        turnId: null,
        type: "thread/identity" as const,
      },
      ...[2, 3, 4].map((sequence) => ({
        createdAt: sequence,
        data: JSON.stringify({ message: `${tag} history ${sequence}` }),
        environmentId: null,
        id: `${tag}-history-${sequence}`,
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        providerThreadId: null,
        scopeKind: "thread" as const,
        sequence,
        threadId: thread.id,
        turnId: null,
        type: "system/error" as const,
      })),
    ])
    .run();
  return thread.id;
}

export function readEvents(db: DbConnection, threadId: string) {
  return db
    .select()
    .from(events)
    .where(eq(events.threadId, threadId))
    .orderBy(events.sequence)
    .all();
}

export async function moveThread(service: TestService, threadId: string) {
  const outcome = await service.archiveThread(threadId);
  if (outcome.status !== "moved") {
    throw new Error(`Expected a completed cold move, got ${outcome.status}.`);
  }
}

export function coldPath(db: DbConnection, threadId: string): string {
  const row = db
    .select({ relativePath: coldThreadArchives.relativePath })
    .from(coldThreadArchives)
    .where(eq(coldThreadArchives.threadId, threadId))
    .get();
  if (row?.relativePath === undefined || row.relativePath === null) {
    throw new Error("Expected the thread to reference a cold file.");
  }
  return row.relativePath;
}

export async function restoreHistory(service: TestService, threadId: string) {
  const state = service.request(threadId);
  return state.state === "restoring"
    ? service.waitForHistory(threadId)
    : state;
}

export function rewindSchemaAfterColdArchives(db: DbConnection): void {
  db.$client.exec(`
    DROP TABLE project_source_folders;
    ALTER TABLE environments DROP COLUMN additional_paths;
    DROP TABLE host_server_access_grants;
    ALTER TABLE host_daemon_sessions DROP COLUMN route_provider_id;
    ALTER TABLE host_daemon_sessions DROP COLUMN route_kind;
    ALTER TABLE thread_purges DROP COLUMN started_at;
    ALTER TABLE projects DROP COLUMN auto_decide;
    DROP INDEX threads_space_archived_deleted_idx;
    ALTER TABLE threads DROP COLUMN space_id;
    DROP TABLE space_projects;
    DROP TABLE space_thread_summaries;
    DROP TABLE spaces;
    DROP TABLE thread_run_states;
    DROP TABLE thread_turn_requests;
    ALTER TABLE hosts DROP COLUMN teardown_blocked_by_environment_id;
    ALTER TABLE hosts ADD COLUMN suspend_retry_at integer;
    ALTER TABLE plugin_marketplaces DROP COLUMN enabled;
    ALTER TABLE environments DROP COLUMN held_by;
    ALTER TABLE environments DROP COLUMN create_pending;
    DROP INDEX IF EXISTS queued_thread_messages_recheck_idx;
    ALTER TABLE queued_thread_messages DROP COLUMN recheck_at;
    DROP INDEX IF EXISTS threads_fork_history_copy_idx;
    DROP INDEX IF EXISTS threads_search_order_idx;
    DROP INDEX IF EXISTS environments_path_idx;
  `);
}
