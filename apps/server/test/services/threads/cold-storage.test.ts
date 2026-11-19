import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  createProject,
  createEnvironment,
  createConnection,
  bumpThreadEventRewriteGeneration,
  coldThreadArchives,
  createPendingInteraction,
  createQueuedThreadMessage,
  deleteThreadEventSuffixInTransaction,
  environments,
  events,
  getStoredProviderSession,
  retainedEventOutputs,
  threads,
  ThreadHistoryNotHotError,
  unarchiveThread,
  upsertHost,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import { noopNotifier } from "@bb/db";
import { eq } from "drizzle-orm";
import {
  createColdStorageService,
  threadHistoryNotHotApiError,
  type ColdMoveStage,
} from "../../../src/services/threads/cold-storage.js";
import { NotificationHub } from "../../../src/ws/hub.js";
import { readColdArchive } from "../../../src/services/threads/cold-storage-format.js";
import {
  appendThreadEvent,
  appendThreadEventInTransaction,
  appendThreadEventsInTransaction,
} from "../../../src/services/threads/thread-events.js";
import { threadScope } from "@bb/domain";
import { requireArchiveRelativePath } from "../../helpers/cold-archive-path.js";
import { createArchivedThread } from "../../helpers/archived-thread.js";

async function createMigratedFileConnection(dataDir: string) {
  const databasePath = join(dataDir, "bb.db");
  const template = createMigratedConnection();
  try {
    await writeFile(databasePath, template.$client.serialize());
  } finally {
    template.$client.close();
  }
  return createConnection(databasePath);
}

function coldStorageArgs(dataDir: string, db: ReturnType<typeof createConnection>) {
  return {
    dataDir,
    databasePath: join(dataDir, "bb.db"),
    db,
    logger: { warn: () => {} },
    notifyHistoryRewritten: () => {},
  };
}

function mappedAppendError(
  db: ReturnType<typeof createConnection>,
  run: () => unknown,
): unknown {
  try {
    run();
  } catch (error) {
    return error instanceof ThreadHistoryNotHotError
      ? threadHistoryNotHotApiError(db, error)
      : error;
  }
  throw new Error("Expected the append to throw.");
}

async function restoreHistory(
  service: ReturnType<typeof createColdStorageService>,
  threadId: string,
  retry = false,
) {
  const state = service.request(threadId, retry ? { retry: true } : undefined);
  return state.state === "restoring"
    ? service.waitForHistory(threadId)
    : state;
}

async function moveThread(
  service: ReturnType<typeof createColdStorageService>,
  threadId: string,
) {
  const outcome = await service.archiveThread(threadId);
  if (outcome.status !== "moved") {
    throw new Error(`Expected a completed cold move, got ${outcome.status}.`);
  }
  return outcome;
}

interface ArchiveFixturePayload {
  dataVersion: number;
  events: Record<string, unknown>[];
  formatVersion: number;
  threadId: string;
}

function archivePlaintext(payload: ArchiveFixturePayload): Buffer {
  return Buffer.from(
    [
      JSON.stringify({
        formatVersion: payload.formatVersion,
        dataVersion: payload.dataVersion,
        threadId: payload.threadId,
      }),
      ...payload.events.map((event) => JSON.stringify(event)),
      "",
    ].join("\n"),
  );
}

function encodeArchive(payload: ArchiveFixturePayload): {
  bytes: Buffer;
  digest: string;
  maxLineBytes: number;
  uncompressedBytes: number;
} {
  const plain = archivePlaintext(payload);
  let lineStart = 0;
  let maxLineBytes = 0;
  while (lineStart < plain.length) {
    const lineEnd = plain.indexOf(0x0a, lineStart);
    if (lineEnd === -1) {
      throw new Error("Archive fixture must end each line with LF.");
    }
    maxLineBytes = Math.max(maxLineBytes, lineEnd - lineStart + 1);
    lineStart = lineEnd + 1;
  }
  return {
    bytes: gzipSync(plain),
    digest: createHash("sha256").update(plain).digest("hex"),
    maxLineBytes,
    uncompressedBytes: plain.length,
  };
}

async function createArchiveFaultFixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "bb-cold-storage-fault-"));
  const db = await createMigratedFileConnection(dataDir);
  const host = upsertHost(db, noopNotifier, { name: "fault host" });
  const { project } = createProject(db, noopNotifier, {
    name: "fault storage",
    source: {
      hostId: host.id,
      path: "/tmp/fault-storage",
      type: "local_path",
    },
  });
  const thread = createArchivedThread(db, noopNotifier, {
    projectId: project.id,
    providerId: "provider",
  });
  const baseline = [
    {
      createdAt: 1,
      data: JSON.stringify({ providerThreadId: "fault-provider" }),
      environmentId: null,
      id: "fault-identity",
      itemId: null,
      itemKind: null,
      parentToolCallId: null,
      providerThreadId: "fault-provider",
      scopeKind: "thread" as const,
      sequence: 1,
      threadId: thread.id,
      turnId: null,
      type: "thread/identity" as const,
    },
    {
      createdAt: 2,
      data: JSON.stringify({ message: "fault history" }),
      environmentId: null,
      id: "fault-history",
      itemId: null,
      itemKind: null,
      parentToolCallId: null,
      providerThreadId: null,
      scopeKind: "thread" as const,
      sequence: 2,
      threadId: thread.id,
      turnId: null,
      type: "system/error" as const,
    },
    {
      createdAt: 3,
      data: JSON.stringify({ message: "fault middle history" }),
      environmentId: null,
      id: "fault-middle-history",
      itemId: null,
      itemKind: null,
      parentToolCallId: null,
      providerThreadId: null,
      scopeKind: "thread" as const,
      sequence: 3,
      threadId: thread.id,
      turnId: null,
      type: "system/error" as const,
    },
    {
      createdAt: 4,
      data: JSON.stringify({ message: "fault final history" }),
      environmentId: null,
      id: "fault-final-history",
      itemId: null,
      itemKind: null,
      parentToolCallId: null,
      providerThreadId: null,
      scopeKind: "thread" as const,
      sequence: 4,
      threadId: thread.id,
      turnId: null,
      type: "system/error" as const,
    },
  ];
  db.insert(events).values(baseline).run();
  db.insert(retainedEventOutputs)
    .values({
      eventId: "fault-identity",
      expiresAt: Date.now() + 60_000,
      outputPath: "aggregatedOutput",
      value: "retained fault output",
    })
    .run();
  const service = createColdStorageService({
    ...coldStorageArgs(dataDir, db),
    now: () => 10,
  });
  await service.archiveThread(thread.id);
  const archive = db
    .select()
    .from(coldThreadArchives)
    .where(eq(coldThreadArchives.threadId, thread.id))
    .get();
  if (archive === undefined) {
    throw new Error("Expected cold archive metadata.");
  }
  return {
    archive,
    archivePath: join(dataDir, requireArchiveRelativePath(archive)),
    baseline,
    dataDir,
    db,
    dispose: async () => {
      db.$client.close();
      await rm(dataDir, { force: true, recursive: true });
    },
    retainedRows: db
      .select()
      .from(events)
      .where(eq(events.threadId, thread.id))
      .orderBy(events.sequence)
      .all(),
    service,
    thread,
  };
}

async function createHotThreadFixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "bb-cold-storage-serial-"));
  const db = await createMigratedFileConnection(dataDir);
  const host = upsertHost(db, noopNotifier, { name: "serial host" });
  const { project } = createProject(db, noopNotifier, {
    name: "serial storage",
    source: {
      hostId: host.id,
      path: "/tmp/serial-storage",
      type: "local_path",
    },
  });
  const thread = createArchivedThread(db, noopNotifier, {
    projectId: project.id,
    providerId: "provider",
  });
  db.insert(events)
    .values([
      {
        createdAt: 1,
        data: JSON.stringify({ providerThreadId: "serial-provider" }),
        environmentId: null,
        id: "serial-identity",
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        providerThreadId: "serial-provider",
        scopeKind: "thread" as const,
        sequence: 1,
        threadId: thread.id,
        turnId: null,
        type: "thread/identity" as const,
      },
      ...[2, 3, 4, 5].map((sequence) => ({
        createdAt: sequence,
        data: JSON.stringify({ message: `serial history ${sequence}` }),
        environmentId: null,
        id: `serial-history-${sequence}`,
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
  const stageHandlers: ((
    stage: ColdMoveStage,
  ) => void | Promise<void>)[] = [];
  const service = createColdStorageService({
    ...coldStorageArgs(dataDir, db),
    now: () => 10,
    onMoveStage: async (stage) => {
      for (const handler of stageHandlers) {
        await handler(stage);
      }
    },
  });
  const archiveDirectory = join(dataDir, "cold-history", thread.id);
  return {
    archiveDirectory,
    dataDir,
    db,
    dispose: async () => {
      await service.dispose();
      db.$client.close();
      await rm(dataDir, { force: true, recursive: true });
    },
    listArchiveFiles: () => readdir(archiveDirectory).catch(() => []),
    onStage: (handler: (stage: ColdMoveStage) => void | Promise<void>) => {
      stageHandlers.push(handler);
    },
    readEvents: () =>
      db
        .select()
        .from(events)
        .where(eq(events.threadId, thread.id))
        .orderBy(events.sequence)
        .all(),
    readArchive: () =>
      db
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, thread.id))
        .get(),
    service,
    stageHandlers,
    thread,
  };
}

describe("cold storage", () => {
  it("streams non-ASCII JSON lines and releases the source after a sink failure", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-cold-storage-reader-"));
    const path = join(dataDir, "history.jsonl.gz");
    const threadId = "stream-thread";
    const payload: ArchiveFixturePayload = {
      dataVersion: 1,
      events: [
        {
          createdAt: 1,
          data: JSON.stringify({ providerThreadId: "stream-provider" }),
          environmentId: null,
          id: "stream-identity",
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: "stream-provider",
          scopeKind: "thread",
          sequence: 1,
          threadId,
          turnId: null,
          type: "thread/identity",
        },
        {
          createdAt: 2,
          data: JSON.stringify(
            { message: `${"Ž世界".repeat(20_000)}\nfinished` },
            null,
            2,
          ),
          environmentId: null,
          id: "stream-history",
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: null,
          scopeKind: "thread",
          sequence: 2,
          threadId,
          turnId: null,
          type: "system/error",
        },
      ],
      formatVersion: 2,
      threadId,
    };
    const encoded = encodeArchive(payload);
    const metadata = {
      dataVersion: payload.dataVersion,
      digest: encoded.digest,
      firstSequence: 1,
      formatVersion: payload.formatVersion,
      lastSequence: 2,
      maxLineBytes: encoded.maxLineBytes,
      rowCount: payload.events.length,
      threadId,
      uncompressedBytes: encoded.uncompressedBytes,
    };
    try {
      await writeFile(path, encoded.bytes);
      const rows: Record<string, unknown>[] = [];
      const summary = await readColdArchive({
        metadata,
        path,
        sink: async (row) => {
          rows.push(row);
        },
      });
      expect(rows).toEqual(payload.events);
      expect(summary).toMatchObject({
        digest: encoded.digest,
        rowCount: payload.events.length,
        uncompressedBytes: encoded.uncompressedBytes,
      });
      await expect(
        readColdArchive({
          metadata,
          path,
          sink: () => {
            throw new Error("sink failure");
          },
        }),
      ).rejects.toThrow("sink failure");
      const missingLf = archivePlaintext(payload).subarray(0, -1);
      const missingLfMetadata = {
        ...metadata,
        digest: createHash("sha256").update(missingLf).digest("hex"),
        uncompressedBytes: missingLf.length,
      };
      await writeFile(path, gzipSync(missingLf));
      await expect(
        readColdArchive({
          metadata: missingLfMetadata,
          path,
          sink: () => {},
        }),
      ).rejects.toThrow("Cold archive must end each line with LF.");
      const smallerBoundMetadata = {
        ...metadata,
        maxLineBytes: metadata.maxLineBytes - 1,
      };
      await writeFile(path, encoded.bytes);
      await expect(
        readColdArchive({
          metadata: smallerBoundMetadata,
          path,
          sink: () => {},
        }),
      ).rejects.toThrow("Cold archive line exceeds its recorded maximum size.");
      for (const maxLineBytes of [undefined, null]) {
        await expect(
          readColdArchive({
            metadata: { ...metadata, maxLineBytes },
            path,
            sink: () => {},
          }),
        ).resolves.toMatchObject({ rowCount: payload.events.length });
      }
      await rm(path);
      expect(existsSync(path)).toBe(false);
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  });

  it("reads a valid measured archive line larger than 64 MiB", async () => {
    const dataDir = await mkdtemp(
      join(tmpdir(), "bb-cold-storage-large-line-"),
    );
    const path = join(dataDir, "history.jsonl.gz");
    const threadId = "large-line-thread";
    const header = Buffer.from(
      `${JSON.stringify({ dataVersion: 1, formatVersion: 2, threadId })}\n`,
    );
    const eventPrefix = Buffer.from(
      `{"id":"large-identity","threadId":"${threadId}","environmentId":null,"scopeKind":"thread","turnId":null,"providerThreadId":"large-provider","sequence":1,"type":"thread/identity","itemId":null,"itemKind":null,"parentToolCallId":null,"data":"{\\"message\\":\\"`,
    );
    const eventSuffix = Buffer.from('\\"}","createdAt":1}\n');
    const eventLine = Buffer.concat([
      eventPrefix,
      Buffer.alloc(65 * 1024 * 1024, "x"),
      eventSuffix,
    ]);
    const plain = Buffer.concat([header, eventLine]);
    const metadata = {
      dataVersion: 1,
      digest: createHash("sha256").update(plain).digest("hex"),
      firstSequence: 1,
      formatVersion: 2,
      lastSequence: 1,
      maxLineBytes: eventLine.length,
      rowCount: 1,
      threadId,
      uncompressedBytes: plain.length,
    };
    try {
      await writeFile(path, gzipSync(plain));
      let rowCount = 0;
      await expect(
        readColdArchive({
          metadata,
          path,
          sink: (row) => {
            rowCount += 1;
            expect(row.data).toHaveLength(65 * 1024 * 1024 + 14);
          },
        }),
      ).resolves.toMatchObject({ maxLineBytes: eventLine.length, rowCount: 1 });
      expect(rowCount).toBe(1);
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  });

  it("keeps appends writable during archive output and yields the stale snapshot", async () => {
    const fixture = await createArchiveFaultFixture();
    let moving: Promise<unknown> | undefined;
    try {
      await expect(restoreHistory(fixture.service, fixture.thread.id)).resolves.toEqual({
        state: "ready",
      });
      const largeEvent = {
        createdAt: 5,
        data: JSON.stringify({
          output: randomBytes(8 * 1024 * 1024).toString("base64"),
        }),
        environmentId: null,
        id: "concurrent-archive-output",
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        providerThreadId: null,
        scopeKind: "thread" as const,
        sequence: 5,
        threadId: fixture.thread.id,
        turnId: null,
        type: "system/error" as const,
      };
      fixture.db.insert(events).values(largeEvent).run();
      const metadataBefore = fixture.db
        .select({
          relativePath: coldThreadArchives.relativePath,
          state: coldThreadArchives.state,
        })
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, fixture.thread.id))
        .get();
      if (metadataBefore === undefined) {
        throw new Error("Expected hot cold-archive metadata.");
      }

      moving = fixture.service.archiveThread(fixture.thread.id);
      const threadDirectory = join(
        fixture.dataDir,
        "cold-history",
        fixture.thread.id,
      );
      let publicationObserved = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const entries = await readdir(threadDirectory).catch(() => []);
        publicationObserved = entries.some(
          (entry) =>
            entry.endsWith(".jsonl.gz"),
        );
        if (publicationObserved) {
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      expect(publicationObserved).toBe(true);
      expect(
        fixture.db.transaction((tx) =>
          appendThreadEventInTransaction(tx, {
            data: { message: "concurrent archive append" },
            environmentId: null,
            scope: threadScope(),
            threadId: fixture.thread.id,
            type: "system/error",
          }),
        ),
      ).toBe(6);
      await expect(moving).resolves.toEqual({ status: "yielded" });
      expect(await readdir(threadDirectory)).toEqual([]);
      expect(
        fixture.db
          .select({
            relativePath: coldThreadArchives.relativePath,
            state: coldThreadArchives.state,
          })
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, fixture.thread.id))
          .get(),
      ).toEqual(metadataBefore);
      expect(
        fixture.db
          .select({ id: events.id })
          .from(events)
          .where(eq(events.threadId, fixture.thread.id))
          .orderBy(events.sequence)
          .all(),
      ).toEqual([
        { id: "fault-identity" },
        { id: "fault-history" },
        { id: "fault-middle-history" },
        { id: "fault-final-history" },
        { id: "concurrent-archive-output" },
        { id: expect.any(String) },
      ]);
    } finally {
      await moving?.catch(() => {});
      await fixture.dispose();
    }
  });

  it("keeps unretained identity rows hot for provider-session ownership", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-cold-storage-identity-"));
    const db = await createMigratedFileConnection(dataDir);
    try {
      const host = upsertHost(db, noopNotifier, { name: "identity host" });
      const { project } = createProject(db, noopNotifier, {
        name: "identity storage",
        source: {
          hostId: host.id,
          path: "/tmp/identity-storage",
          type: "local_path",
        },
      });
      const thread = createArchivedThread(db, noopNotifier, {
        projectId: project.id,
        providerId: "provider",
      });
      const baseline = [
        {
          createdAt: 1,
          data: JSON.stringify({ providerThreadId: "unretained-provider" }),
          environmentId: null,
          id: "unretained-identity",
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: "unretained-provider",
          scopeKind: "thread" as const,
          sequence: 1,
          threadId: thread.id,
          turnId: null,
          type: "thread/identity" as const,
        },
        ...Array.from({ length: 160 }, (_, index) => ({
          createdAt: index + 2,
          data: JSON.stringify({
            chunk: "x".repeat(((index % 4) + 1) * 1024),
            message: `moved ordinary history ${index}`,
          }),
          environmentId: null,
          id: `unretained-history-${index}`,
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: null,
          scopeKind: "thread" as const,
          sequence: index + 2,
          threadId: thread.id,
          turnId: null,
          type: "system/error" as const,
        })),
      ];
      db.insert(events).values(baseline).run();
      const service = createColdStorageService({
        ...coldStorageArgs(dataDir, db),
        now: () => 10,
      });

      expect(getStoredProviderSession(db, thread.id)).toMatchObject({
        kind: "owned",
        providerThreadId: "unretained-provider",
      });
      expect((await moveThread(service, thread.id)).movedRows).toBe(
        baseline.length - 1,
      );
      expect(getStoredProviderSession(db, thread.id)).toMatchObject({
        kind: "owned",
        providerThreadId: "unretained-provider",
      });
      await expect(restoreHistory(service, thread.id)).resolves.toEqual({
        state: "ready",
      });
      expect(getStoredProviderSession(db, thread.id)).toMatchObject({
        kind: "owned",
        providerThreadId: "unretained-provider",
      });
      expect(
        db
          .select()
          .from(events)
          .where(eq(events.threadId, thread.id))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(baseline);
    } finally {
      db.$client.close();
      await rm(dataDir, { force: true, recursive: true });
    }
  });

  it("round-trips complete event rows, reuses retained owners, and rejects conflicts", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-cold-storage-"));
    const db = await createMigratedFileConnection(dataDir);
    try {
      const host = upsertHost(db, noopNotifier, { name: "cold storage host" });
      const { project } = createProject(db, noopNotifier, {
        name: "cold storage",
        source: {
          hostId: host.id,
          path: "/tmp/cold-storage",
          type: "local_path",
        },
      });
      const thread = createArchivedThread(db, noopNotifier, {
        projectId: project.id,
        providerId: "provider",
      });
      const baseline = [
        {
          createdAt: 1,
          data: JSON.stringify({ providerThreadId: "provider-thread" }),
          environmentId: null,
          id: "event-one",
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: "provider-thread",
          scopeKind: "thread" as const,
          sequence: 1,
          threadId: thread.id,
          turnId: null,
          type: "thread/identity" as const,
        },
        {
          createdAt: 2,
          data: JSON.stringify({
            message: "second",
            large: "x".repeat(128 * 1024),
          }),
          environmentId: null,
          id: "event-two",
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: null,
          scopeKind: "thread" as const,
          sequence: 2,
          threadId: thread.id,
          turnId: null,
          type: "system/error" as const,
        },
      ];
      db.insert(events).values(baseline).run();
      db.insert(retainedEventOutputs)
        .values({
          eventId: "event-one",
          expiresAt: Date.now() + 60_000,
          outputPath: "aggregatedOutput",
          value: "retained output",
        })
        .run();
      const service = createColdStorageService({
        ...coldStorageArgs(dataDir, db),
        now: () => 10,
      });

      expect(getStoredProviderSession(db, thread.id)).toMatchObject({
        kind: "owned",
        providerThreadId: "provider-thread",
      });

      const moved = await moveThread(service, thread.id);
      expect(moved.movedRows).toBe(1);
      expect(moved.compressedBytes).toBeGreaterThan(0);
      expect(
        db.select().from(events).where(eq(events.threadId, thread.id)).all(),
      ).toEqual([baseline[0]]);
      expect(
        db
          .select({
            maxLineBytes: coldThreadArchives.maxLineBytes,
            relativePath: coldThreadArchives.relativePath,
            state: coldThreadArchives.state,
          })
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, thread.id))
          .get(),
      ).toMatchObject({ maxLineBytes: expect.any(Number), state: "cold" });
      const firstArchive = db
        .select({ relativePath: coldThreadArchives.relativePath })
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, thread.id))
        .get();
      expect(firstArchive).toBeDefined();
      await expect(service.archiveThread(thread.id)).rejects.toThrow(
        "Thread history already has an authoritative cold archive.",
      );
      expect(existsSync(join(dataDir, requireArchiveRelativePath(firstArchive!)))).toBe(true);
      expect(getStoredProviderSession(db, thread.id)).toMatchObject({
        kind: "owned",
        providerThreadId: "provider-thread",
      });

      await expect(restoreHistory(service, thread.id)).resolves.toEqual({
        state: "ready",
      });
      expect(
        db
          .select()
          .from(events)
          .where(eq(events.threadId, thread.id))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(baseline);
      expect(
        db
          .select()
          .from(retainedEventOutputs)
          .where(eq(retainedEventOutputs.eventId, "event-one"))
          .all(),
      ).toHaveLength(1);
      expect(getStoredProviderSession(db, thread.id)).toMatchObject({
        kind: "owned",
        providerThreadId: "provider-thread",
      });

      const hotThread = createArchivedThread(db, noopNotifier, {
        projectId: project.id,
        providerId: "provider",
      });
      const coldAppend = {
        data: { message: "cold append" },
        environmentId: null,
        scope: threadScope(),
        threadId: thread.id,
        type: "system/error" as const,
      };
      const hotAppend = {
        data: { message: "hot append" },
        environmentId: null,
        scope: threadScope(),
        threadId: hotThread.id,
        type: "system/error" as const,
      };

      await service.archiveThread(thread.id);
      expect(
        mappedAppendError(db, () =>
          db.transaction((tx) =>
            appendThreadEventInTransaction(tx, coldAppend),
          ),
        ),
      ).toMatchObject({ body: { code: "history_not_loaded" } });
      expect(
        db.select().from(events).where(eq(events.threadId, thread.id)).all(),
      ).toHaveLength(1);
      expect(
        db.transaction((tx) => appendThreadEventInTransaction(tx, hotAppend)),
      ).toBe(1);
      expect(
        mappedAppendError(db, () =>
          db.transaction((tx) =>
            appendThreadEventsInTransaction(tx, [
              { ...hotAppend, data: { message: "mixed hot append" } },
              coldAppend,
            ]),
          ),
        ),
      ).toMatchObject({ body: { code: "history_not_loaded" } });
      expect(
        db.select().from(events).where(eq(events.threadId, hotThread.id)).all(),
      ).toHaveLength(1);
      expect(
        db.transaction((tx) =>
          appendThreadEventInTransaction(tx, {
            ...hotAppend,
            data: { message: "later hot append" },
          }),
        ),
      ).toBe(2);
      await expect(restoreHistory(service, thread.id)).resolves.toEqual({
        state: "ready",
      });

      await service.archiveThread(thread.id);
      const secondArchive = db
        .select({
          relativePath: coldThreadArchives.relativePath,
          state: coldThreadArchives.state,
        })
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, thread.id))
        .get();
      expect(secondArchive).toBeDefined();
      expect(secondArchive?.relativePath).not.toBe(firstArchive?.relativePath);
      expect(existsSync(join(dataDir, requireArchiveRelativePath(firstArchive!)))).toBe(false);
      await expect(restoreHistory(service, thread.id)).resolves.toEqual({
        state: "ready",
      });
      const archiveBeforeFailure = db
        .select({
          relativePath: coldThreadArchives.relativePath,
          state: coldThreadArchives.state,
        })
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, thread.id))
        .get();

      const archiveDirectory = join(
        dataDir,
        "cold-history",
        thread.id,
      );
      const heldArchiveDirectory = join(dataDir, "held-cold-history");
      try {
        await mkdir(archiveDirectory, { recursive: true });
        await rename(archiveDirectory, heldArchiveDirectory);
        await writeFile(archiveDirectory, "not a directory");
        const failingService = createColdStorageService({
          ...coldStorageArgs(dataDir, db),
          now: () => 11,
        });
        await expect(failingService.archiveThread(thread.id)).rejects.toThrow();
        expect(
          db
            .select()
            .from(events)
            .where(eq(events.threadId, thread.id))
            .orderBy(events.sequence)
            .all(),
        ).toEqual(baseline);
        expect(
          db
            .select({
              relativePath: coldThreadArchives.relativePath,
              state: coldThreadArchives.state,
            })
            .from(coldThreadArchives)
            .where(eq(coldThreadArchives.threadId, thread.id))
            .get(),
        ).toEqual(archiveBeforeFailure);
        expect(await readdir(heldArchiveDirectory)).toEqual([]);
      } finally {
        await rm(archiveDirectory, { force: true });
        await rename(heldArchiveDirectory, archiveDirectory);
      }

      await service.archiveThread(thread.id);
      db.update(coldThreadArchives)
        .set({ state: "restoring" })
        .where(eq(coldThreadArchives.threadId, thread.id))
        .run();
      const restarted = createColdStorageService({
        ...coldStorageArgs(dataDir, db),
        now: () => 11,
      });
      await restarted.recoverInterruptedRestores();
      await expect(restoreHistory(restarted, thread.id, true)).resolves.toEqual({
        state: "ready",
      });

      await service.archiveThread(thread.id);
      db.update(events)
        .set({ data: JSON.stringify({ message: "conflict" }) })
        .where(eq(events.id, "event-one"))
        .run();
      await expect(restoreHistory(service, thread.id)).resolves.toMatchObject({
        category: "conflict",
        kind: "permanent",
        state: "failed",
      });
      expect(
        db.select().from(events).where(eq(events.threadId, thread.id)).all(),
      ).toHaveLength(1);
    } finally {
      db.$client.close();
      await rm(dataDir, { force: true, recursive: true });
    }
  });

  const archiveFaults = [
    "metadata format version",
    "metadata data version",
    "payload data version",
    "metadata row count",
    "metadata sequence bound",
    "metadata byte count",
    "metadata invalid line bound",
    "metadata smaller line bound",
    "checksum mismatch",
    "truncated gzip",
    "invalid UTF-8",
    "checksum-consistent sequence disorder",
    "duplicate event ID",
    "invalid row field",
    "mismatched thread identity",
    "unsupported row field",
  ] as const;

  for (const fault of archiveFaults) {
    it(`rejects ${fault} without losing retained history and retries`, async () => {
      const fixture = await createArchiveFaultFixture();
      try {
        const originalBytes = await readFile(fixture.archivePath);
        const payload = {
          dataVersion: 1,
          events: fixture.baseline.map((row): Record<string, unknown> => ({
            ...row,
          })),
          formatVersion: 2,
          threadId: fixture.thread.id,
        };
        const history = payload.events.at(1);
        if (history === undefined) {
          throw new Error("Expected ordinary archived history.");
        }
        const retainedOutputs = fixture.db
          .select()
          .from(retainedEventOutputs)
          .where(eq(retainedEventOutputs.eventId, "fault-identity"))
          .all();
        let changedBytes: Uint8Array = originalBytes;
        let contentChanged = false;

        switch (fault) {
          case "metadata format version":
            fixture.db
              .update(coldThreadArchives)
              .set({ formatVersion: fixture.archive.formatVersion + 1 })
              .where(eq(coldThreadArchives.threadId, fixture.thread.id))
              .run();
            break;
          case "metadata data version":
            fixture.db
              .update(coldThreadArchives)
              .set({ dataVersion: fixture.archive.dataVersion + 1 })
              .where(eq(coldThreadArchives.threadId, fixture.thread.id))
              .run();
            break;
          case "payload data version":
            payload.dataVersion += 1;
            contentChanged = true;
            break;
          case "metadata row count":
            fixture.db
              .update(coldThreadArchives)
              .set({ rowCount: fixture.archive.rowCount + 1 })
              .where(eq(coldThreadArchives.threadId, fixture.thread.id))
              .run();
            break;
          case "metadata sequence bound":
            fixture.db
              .update(coldThreadArchives)
              .set({ lastSequence: fixture.archive.lastSequence + 1 })
              .where(eq(coldThreadArchives.threadId, fixture.thread.id))
              .run();
            break;
          case "metadata byte count":
            fixture.db
              .update(coldThreadArchives)
              .set({
                uncompressedBytes: fixture.archive.uncompressedBytes + 1,
              })
              .where(eq(coldThreadArchives.threadId, fixture.thread.id))
              .run();
            break;
          case "metadata invalid line bound":
            fixture.db
              .update(coldThreadArchives)
              .set({ maxLineBytes: 0 })
              .where(eq(coldThreadArchives.threadId, fixture.thread.id))
              .run();
            break;
          case "metadata smaller line bound":
            fixture.db
              .update(coldThreadArchives)
              .set({ maxLineBytes: 1 })
              .where(eq(coldThreadArchives.threadId, fixture.thread.id))
              .run();
            break;
          case "checksum mismatch":
            fixture.db
              .update(coldThreadArchives)
              .set({ digest: "0".repeat(64) })
              .where(eq(coldThreadArchives.threadId, fixture.thread.id))
              .run();
            break;
          case "truncated gzip":
            changedBytes = originalBytes.subarray(0, -1);
            break;
          case "invalid UTF-8": {
            const plain = archivePlaintext(payload);
            const marker = plain.indexOf(Buffer.from("fault history"));
            if (marker === -1) {
              throw new Error("Expected archive text marker.");
            }
            plain[marker] = 0xc3;
            changedBytes = gzipSync(plain);
            fixture.db
              .update(coldThreadArchives)
              .set({
                digest: createHash("sha256").update(plain).digest("hex"),
                uncompressedBytes: plain.length,
              })
              .where(eq(coldThreadArchives.threadId, fixture.thread.id))
              .run();
            break;
          }
          case "checksum-consistent sequence disorder": {
            const second = payload.events.at(1);
            const third = payload.events.at(2);
            if (second === undefined || third === undefined) {
              throw new Error("Expected internal archive rows.");
            }
            payload.events.splice(1, 2, third, second);
            contentChanged = true;
            break;
          }
          case "duplicate event ID":
            history.id = fixture.baseline[0].id;
            contentChanged = true;
            break;
          case "invalid row field":
            history.scopeKind = "unsupported";
            contentChanged = true;
            break;
          case "mismatched thread identity":
            payload.threadId = "another-thread";
            contentChanged = true;
            break;
          case "unsupported row field":
            Object.assign(history, { unsupported: true });
            contentChanged = true;
            break;
        }

        if (contentChanged) {
          const encoded = encodeArchive(payload);
          changedBytes = encoded.bytes;
          fixture.db
            .update(coldThreadArchives)
            .set({
              digest: encoded.digest,
              maxLineBytes: encoded.maxLineBytes,
              uncompressedBytes: encoded.uncompressedBytes,
            })
            .where(eq(coldThreadArchives.threadId, fixture.thread.id))
            .run();
        }
        await writeFile(fixture.archivePath, changedBytes);

        if (fault === "checksum-consistent sequence disorder") {
          await expect(
            restoreHistory(fixture.service, fixture.thread.id),
          ).resolves.toMatchObject({
            category: "unverified_history",
            kind: "permanent",
            state: "failed",
          });
        } else {
          await expect(
            restoreHistory(fixture.service, fixture.thread.id),
          ).resolves.toMatchObject({ state: "failed" });
        }
        expect(
          fixture.db
            .select({ state: coldThreadArchives.state })
            .from(coldThreadArchives)
            .where(eq(coldThreadArchives.threadId, fixture.thread.id))
            .get(),
        ).toEqual({ state: "failed" });
        expect(await readFile(fixture.archivePath)).toEqual(changedBytes);
        expect(
          fixture.db
            .select()
            .from(events)
            .where(eq(events.threadId, fixture.thread.id))
            .orderBy(events.sequence)
            .all(),
        ).toEqual(fixture.retainedRows);
        expect(
          fixture.db
            .select()
            .from(retainedEventOutputs)
            .where(eq(retainedEventOutputs.eventId, "fault-identity"))
            .all(),
        ).toEqual(retainedOutputs);

        await writeFile(fixture.archivePath, originalBytes);
        fixture.db
          .update(coldThreadArchives)
          .set({
            dataVersion: fixture.archive.dataVersion,
            digest: fixture.archive.digest,
            firstSequence: fixture.archive.firstSequence,
            formatVersion: fixture.archive.formatVersion,
            lastSequence: fixture.archive.lastSequence,
            maxLineBytes: fixture.archive.maxLineBytes,
            rowCount: fixture.archive.rowCount,
            uncompressedBytes: fixture.archive.uncompressedBytes,
          })
          .where(eq(coldThreadArchives.threadId, fixture.thread.id))
          .run();
        await expect(
          restoreHistory(fixture.service, fixture.thread.id, true),
        ).resolves.toEqual({ state: "ready" });
        expect(
          fixture.db
            .select()
            .from(events)
            .where(eq(events.threadId, fixture.thread.id))
            .orderBy(events.sequence)
            .all(),
        ).toEqual(fixture.baseline);
      } finally {
        await fixture.dispose();
      }
    });
  }

  it("rejects invalid hot rows before publishing a cold archive", async () => {
    const fixture = await createArchiveFaultFixture();
    try {
      await expect(restoreHistory(fixture.service, fixture.thread.id)).resolves.toEqual({
        state: "ready",
      });
      const metadataBefore = fixture.db
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, fixture.thread.id))
        .get();
      fixture.db
        .update(events)
        .set({ data: "not JSON" })
        .where(eq(events.id, "fault-history"))
        .run();
      const rowsBefore = fixture.db
        .select()
        .from(events)
        .where(eq(events.threadId, fixture.thread.id))
        .orderBy(events.sequence)
        .all();

      await expect(
        fixture.service.archiveThread(fixture.thread.id),
      ).rejects.toThrow("Cold archive event data is not valid JSON.");
      expect(
        fixture.db
          .select()
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, fixture.thread.id))
          .get(),
      ).toEqual(metadataBefore);
      expect(
        await readdir(
          join(fixture.dataDir, "cold-history", fixture.thread.id),
        ).catch(() => []),
      ).toEqual([]);
      expect(
        fixture.db
          .select()
          .from(events)
          .where(eq(events.threadId, fixture.thread.id))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(rowsBefore);
    } finally {
      await fixture.dispose();
    }
  });

  it("re-archives history after a repaired failed restore", async () => {
    const fixture = await createArchiveFaultFixture();
    try {
      const originalBytes = await readFile(fixture.archivePath);
      await writeFile(fixture.archivePath, originalBytes.subarray(0, -1));
      await expect(
        restoreHistory(fixture.service, fixture.thread.id),
      ).resolves.toMatchObject({ state: "failed" });
      await writeFile(fixture.archivePath, originalBytes);

      await expect(
        restoreHistory(fixture.service, fixture.thread.id, true),
      ).resolves.toEqual({ state: "ready" });
      expect(
        (await moveThread(fixture.service, fixture.thread.id)).movedRows,
      ).toBe(fixture.baseline.length - 1);
      await expect(restoreHistory(fixture.service, fixture.thread.id)).resolves.toEqual({
        state: "ready",
      });
      expect(
        fixture.db
          .select()
          .from(events)
          .where(eq(events.threadId, fixture.thread.id))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(fixture.baseline);
    } finally {
      await fixture.dispose();
    }
  });

  it("restores missing environments as null while reusing retained identity rows", async () => {
    const dataDir = await mkdtemp(
      join(tmpdir(), "bb-cold-storage-environment-"),
    );
    const db = await createMigratedFileConnection(dataDir);
    try {
      const host = upsertHost(db, noopNotifier, { name: "environment host" });
      const { project } = createProject(db, noopNotifier, {
        name: "environment storage",
        source: {
          hostId: host.id,
          path: "/tmp/environment-storage",
          type: "local_path",
        },
      });
      const environment = createEnvironment(db, noopNotifier, {
        hostId: host.id,
        path: "/tmp/environment-storage",
        providerOwnsPath: false,
        projectId: project.id,
      });
      const thread = createArchivedThread(db, noopNotifier, {
        environmentId: environment.id,
        projectId: project.id,
        providerId: "provider",
      });
      const baseline = [
        {
          createdAt: 1,
          data: JSON.stringify({ providerThreadId: "environment-provider" }),
          environmentId: environment.id,
          id: "environment-identity",
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: "environment-provider",
          scopeKind: "thread" as const,
          sequence: 1,
          threadId: thread.id,
          turnId: null,
          type: "thread/identity" as const,
        },
        {
          createdAt: 2,
          data: JSON.stringify({ message: "environment history" }),
          environmentId: environment.id,
          id: "environment-history",
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: null,
          scopeKind: "thread" as const,
          sequence: 2,
          threadId: thread.id,
          turnId: null,
          type: "system/error" as const,
        },
        {
          createdAt: 3,
          data: JSON.stringify(
            {
              item: {
                aggregatedOutput: "Sveiki, 世界\nnext line",
                approvalStatus: null,
                command: "printf 'Žā'",
                cwd: "/tmp/environment-storage",
                id: "environment-command",
                parentToolCallId: "environment-parent-tool",
                status: "completed",
                type: "commandExecution",
              },
              providerThreadId: "environment-provider",
            },
            null,
            2,
          ),
          environmentId: environment.id,
          id: "environment-command-completed",
          itemId: "environment-command",
          itemKind: "commandExecution" as const,
          parentToolCallId: "environment-parent-tool",
          providerThreadId: "environment-provider",
          scopeKind: "turn" as const,
          sequence: 3,
          threadId: thread.id,
          turnId: "environment-turn",
          type: "item/completed" as const,
        },
      ];
      db.insert(events).values(baseline).run();
      db.insert(retainedEventOutputs)
        .values({
          eventId: "environment-identity",
          expiresAt: Date.now() + 60_000,
          outputPath: "aggregatedOutput",
          value: "retained environment output",
        })
        .run();
      const service = createColdStorageService({
        ...coldStorageArgs(dataDir, db),
        now: () => 10,
      });

      expect((await moveThread(service, thread.id)).movedRows).toBe(2);
      await expect(restoreHistory(service, thread.id)).resolves.toEqual({
        state: "ready",
      });
      expect(
        db
          .select()
          .from(events)
          .where(eq(events.threadId, thread.id))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(baseline);

      expect((await moveThread(service, thread.id)).movedRows).toBe(2);
      db.delete(environments).where(eq(environments.id, environment.id)).run();
      expect(
        db
          .select({ environmentId: events.environmentId })
          .from(events)
          .where(eq(events.id, "environment-identity"))
          .get(),
      ).toEqual({ environmentId: null });
      await expect(restoreHistory(service, thread.id)).resolves.toEqual({
        state: "ready",
      });
      expect(
        db
          .select()
          .from(events)
          .where(eq(events.threadId, thread.id))
          .orderBy(events.sequence)
          .all(),
      ).toEqual(baseline.map((row) => ({ ...row, environmentId: null })));
      expect(
        db
          .select()
          .from(retainedEventOutputs)
          .where(eq(retainedEventOutputs.eventId, "environment-identity"))
          .all(),
      ).toHaveLength(1);
      expect(
        db.transaction((tx) =>
          appendThreadEventInTransaction(tx, {
            data: { message: "restored environment append" },
            environmentId: null,
            scope: threadScope(),
            threadId: thread.id,
            type: "system/error",
          }),
        ),
      ).toBe(4);
    } finally {
      db.$client.close();
      await rm(dataDir, { force: true, recursive: true });
    }
  });
  describe("move and append serialization", () => {
    const appendBoundaries = ["appendThreadEvent", "waitForAppend"] as const;
    const stages = ["row-written", "published", "verified"] as const;
    const cases = appendBoundaries.flatMap((boundary) =>
      stages.map((stage) => ({ boundary, stage })),
    );

    it.each(cases)(
      "yields the move to an append at $boundary after $stage",
      async ({ boundary, stage }) => {
        const fixture = await createHotThreadFixture();
        try {
          const baseline = fixture.readEvents();
          let appended = false;
          const filesAtAppend: string[][] = [];
          fixture.onStage(async (observed) => {
            if (observed !== stage || appended) return;
            appended = true;
            filesAtAppend.push(await fixture.listArchiveFiles());
            const append = {
              data: { message: "append during move" },
              environmentId: null,
              scope: threadScope(),
              threadId: fixture.thread.id,
              type: "system/error" as const,
            };
            if (boundary === "appendThreadEvent") {
              appendThreadEvent(
                {
                  coldStorage: fixture.service,
                  db: fixture.db,
                  hub: new NotificationHub(),
                },
                append,
              );
            } else {
              await expect(
                fixture.service.waitForAppend(fixture.thread.id),
              ).resolves.toEqual({ state: "ready" });
              fixture.db.transaction((tx) =>
                appendThreadEventInTransaction(tx, append),
              );
            }
          });

          await expect(
            fixture.service.archiveThread(fixture.thread.id),
          ).resolves.toEqual({ status: "yielded" });

          expect(appended).toBe(true);
          if (stage !== "row-written") {
            expect(filesAtAppend[0]).toHaveLength(1);
          }
          const afterAppend = fixture.readEvents();
          expect(afterAppend.slice(0, baseline.length)).toEqual(baseline);
          expect(afterAppend).toHaveLength(baseline.length + 1);
          expect(afterAppend.at(-1)).toMatchObject({
            sequence: baseline.length + 1,
            type: "system/error",
          });
          expect(fixture.readArchive()).toBeUndefined();
          expect(await fixture.listArchiveFiles()).toEqual([]);

          fixture.stageHandlers.length = 0;
          const moved = await moveThread(fixture.service, fixture.thread.id);
          expect(moved.movedRows).toBe(afterAppend.length - 1);
          expect(fixture.readArchive()).toMatchObject({ state: "cold" });
          expect(await fixture.listArchiveFiles()).toHaveLength(1);
          await expect(
            restoreHistory(fixture.service, fixture.thread.id),
          ).resolves.toEqual({ state: "ready" });
          expect(fixture.readEvents()).toEqual(afterAppend);
        } finally {
          await fixture.dispose();
        }
      },
    );

    it("runs exactly one of two concurrent moves for a thread", async () => {
      const fixture = await createHotThreadFixture();
      try {
        const outcomes = await Promise.all([
          fixture.service.archiveThread(fixture.thread.id),
          fixture.service.archiveThread(fixture.thread.id),
        ]);
        expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
          "busy",
          "moved",
        ]);
        expect(await fixture.listArchiveFiles()).toHaveLength(1);
        expect(fixture.readArchive()).toMatchObject({ state: "cold" });
      } finally {
        await fixture.dispose();
      }
    });

    it("yields a move when an unguarded direct append lands before the commit", async () => {
      const fixture = await createHotThreadFixture();
      try {
        const baseline = fixture.readEvents();
        fixture.onStage((stage) => {
          if (stage !== "verified") return;
          fixture.db.transaction((tx) =>
            appendThreadEventInTransaction(tx, {
              data: { message: "direct append before commit" },
              environmentId: null,
              scope: threadScope(),
              threadId: fixture.thread.id,
              type: "system/error",
            }),
          );
        });

        await expect(
          fixture.service.archiveThread(fixture.thread.id),
        ).resolves.toEqual({ status: "yielded" });

        expect(fixture.readArchive()).toBeUndefined();
        expect(await fixture.listArchiveFiles()).toEqual([]);
        const afterAppend = fixture.readEvents();
        expect(afterAppend.slice(0, baseline.length)).toEqual(baseline);
        expect(afterAppend).toHaveLength(baseline.length + 1);
      } finally {
        await fixture.dispose();
      }
    });

    describe("settledness", () => {
      type HotFixture = Awaited<ReturnType<typeof createHotThreadFixture>>;
      const unsettledConditions: {
        apply: (fixture: HotFixture) => void;
        name: string;
      }[] = [
        {
          name: "an active thread",
          apply: (fixture) =>
            fixture.db
              .update(threads)
              .set({ status: "active" })
              .where(eq(threads.id, fixture.thread.id))
              .run(),
        },
        {
          name: "a pending interaction",
          apply: (fixture) => {
            createPendingInteraction(fixture.db, {
              originKind: "plugin",
              payload: JSON.stringify({ kind: "plugin", title: "Confirm" }),
              pluginId: "plugin-settled",
              rendererId: "renderer-settled",
              threadId: fixture.thread.id,
              turnId: null,
            });
          },
        },
        {
          name: "an open background task",
          apply: (fixture) => {
            fixture.db
              .insert(events)
              .values({
                createdAt: 6,
                data: JSON.stringify({
                  providerThreadId: "serial-provider",
                  item: {
                    description: "Command bg-1",
                    foreground: false,
                    id: "bg-1",
                    skipTranscript: false,
                    status: "pending",
                    taskStatus: "running",
                    taskType: "local_bash",
                    type: "backgroundTask",
                  },
                }),
                environmentId: null,
                id: "serial-background-task",
                itemId: "bg-1",
                itemKind: "backgroundTask",
                parentToolCallId: null,
                providerThreadId: "serial-provider",
                scopeKind: "turn",
                sequence: 6,
                threadId: fixture.thread.id,
                turnId: "serial-turn",
                type: "item/started",
              })
              .run();
          },
        },
        {
          name: "a queued message",
          apply: (fixture) => {
            createQueuedThreadMessage(fixture.db, noopNotifier, {
              content: [{ type: "text", text: "Queued", mentions: [] }],
              model: "gpt-5",
              payload: { kind: "inline" },
              permissionMode: "full",
              reasoningLevel: "medium",
              sendAt: null,
              senderThreadId: null,
              serviceTier: "default",
              systemNotice: null,
              threadId: fixture.thread.id,
              waitingOn: null,
            });
          },
        },
      ];

      it.each(unsettledConditions)(
        "yields before any file work for $name",
        async ({ apply }) => {
          const fixture = await createHotThreadFixture();
          try {
            apply(fixture);
            const baseline = fixture.readEvents();
            const stages: ColdMoveStage[] = [];
            fixture.onStage((stage) => {
              stages.push(stage);
            });

            await expect(
              fixture.service.archiveThread(fixture.thread.id),
            ).resolves.toEqual({ status: "yielded" });

            expect(stages).toEqual([]);
            expect(fixture.readArchive()).toBeUndefined();
            expect(await fixture.listArchiveFiles()).toEqual([]);
            expect(fixture.readEvents()).toEqual(baseline);
          } finally {
            await fixture.dispose();
          }
        },
      );

      it.each(unsettledConditions)(
        "yields at commit and removes the file when $name appears after verification",
        async ({ apply }) => {
          const fixture = await createHotThreadFixture();
          try {
            const baseline = fixture.readEvents();
            fixture.onStage((stage) => {
              if (stage === "verified") apply(fixture);
            });

            await expect(
              fixture.service.archiveThread(fixture.thread.id),
            ).resolves.toEqual({ status: "yielded" });

            expect(fixture.readArchive()).toBeUndefined();
            expect(await fixture.listArchiveFiles()).toEqual([]);
            expect(
              fixture
                .readEvents()
                .filter((row) => baseline.some((kept) => kept.id === row.id)),
            ).toEqual(baseline);
          } finally {
            await fixture.dispose();
          }
        },
      );

      it("yields an unarchived settled thread before any file work", async () => {
        const fixture = await createHotThreadFixture();
        try {
          fixture.db
            .update(threads)
            .set({ archivedAt: null })
            .where(eq(threads.id, fixture.thread.id))
            .run();
          const baseline = fixture.readEvents();
          const stages: ColdMoveStage[] = [];
          fixture.onStage((stage) => {
            stages.push(stage);
          });

          await expect(
            fixture.service.archiveThread(fixture.thread.id),
          ).resolves.toEqual({ status: "yielded" });

          expect(stages).toEqual([]);
          expect(fixture.readArchive()).toBeUndefined();
          expect(await fixture.listArchiveFiles()).toEqual([]);
          expect(existsSync(join(fixture.dataDir, "cold-history"))).toBe(false);
          expect(fixture.readEvents()).toEqual(baseline);
        } finally {
          await fixture.dispose();
        }
      });

      it("still moves a settled archived thread", async () => {
        const fixture = await createHotThreadFixture();
        try {
          await expect(
            fixture.service.archiveThread(fixture.thread.id),
          ).resolves.toMatchObject({ status: "moved" });

          expect(fixture.readArchive()).toMatchObject({ state: "cold" });
          expect(await fixture.listArchiveFiles()).toHaveLength(1);
        } finally {
          await fixture.dispose();
        }
      });
    });

    const mutationPaths: {
      mutate: (fixture: Awaited<ReturnType<typeof createHotThreadFixture>>) => void;
      name: string;
    }[] = [
      {
        name: "an append at the end of the history",
        mutate: (fixture) =>
          fixture.db.transaction((tx) =>
            appendThreadEventInTransaction(tx, {
              data: { message: "mutation append" },
              environmentId: null,
              scope: threadScope(),
              threadId: fixture.thread.id,
              type: "system/error",
            }),
          ),
      },
      {
        name: "a suffix delete that rewrites the thread",
        mutate: (fixture) =>
          fixture.db.transaction((tx) =>
            deleteThreadEventSuffixInTransaction(tx, {
              cutoffSequence: 5,
              oldMaxSequence: 5,
              threadId: fixture.thread.id,
            }),
          ),
      },
      {
        name: "a middle-row delete that bumps no rewrite generation",
        mutate: (fixture) =>
          fixture.db
            .delete(events)
            .where(eq(events.id, "serial-history-3"))
            .run(),
      },
      {
        name: "an in-place update that bumps the rewrite generation",
        mutate: (fixture) => {
          fixture.db
            .update(events)
            .set({ data: JSON.stringify({ message: "rewritten" }) })
            .where(eq(events.id, "serial-history-3"))
            .run();
          bumpThreadEventRewriteGeneration(fixture.db, fixture.thread.id);
        },
      },
    ];

    it.each(mutationPaths)(
      "yields a move after $name lands before the commit",
      async ({ mutate }) => {
        const fixture = await createHotThreadFixture();
        try {
          fixture.onStage((stage) => {
            if (stage === "verified") mutate(fixture);
          });
          const mutated = fixture.readEvents();
          expect(mutated).toHaveLength(5);

          await expect(
            fixture.service.archiveThread(fixture.thread.id),
          ).resolves.toEqual({ status: "yielded" });

          expect(fixture.readArchive()).toBeUndefined();
          expect(await fixture.listArchiveFiles()).toEqual([]);
          expect(
            fixture.readEvents().some((row) => row.type === "system/error"),
          ).toBe(true);
        } finally {
          await fixture.dispose();
        }
      },
    );

    it.each([
      {
        name: "unarchives the thread without aborting the move",
        undo: (fixture: Awaited<ReturnType<typeof createHotThreadFixture>>) =>
          unarchiveThread(fixture.db, noopNotifier, fixture.thread.id),
      },
      {
        name: "aborts the move the way the unarchive route does",
        undo: (fixture: Awaited<ReturnType<typeof createHotThreadFixture>>) =>
          fixture.service.yieldMoveToAppend(fixture.thread.id),
      },
    ])(
      "yields a move and keeps the thread hot when a user $name between publication and commit",
      async ({ undo }) => {
        const fixture = await createHotThreadFixture();
        try {
          const baseline = fixture.readEvents();
          fixture.onStage((stage) => {
            if (stage === "published") undo(fixture);
          });

          await expect(
            fixture.service.archiveThread(fixture.thread.id),
          ).resolves.toEqual({ status: "yielded" });

          expect(fixture.readArchive()).toBeUndefined();
          expect(await fixture.listArchiveFiles()).toEqual([]);
          expect(fixture.readEvents()).toEqual(baseline);
        } finally {
          await fixture.dispose();
        }
      },
    );

    it.each(["cold", "restoring", "failed"] as const)(
      "rejects an in-transaction append into a %s thread and appends after restore",
      async (archiveState) => {
        const fixture = await createHotThreadFixture();
        try {
          const append = {
            data: { message: "append into non-hot history" },
            environmentId: null,
            scope: threadScope(),
            threadId: fixture.thread.id,
            type: "system/error" as const,
          };
          const moved = await moveThread(fixture.service, fixture.thread.id);
          const retained = fixture.readEvents();
          expect(moved.movedRows).toBeGreaterThan(0);
          fixture.db
            .update(coldThreadArchives)
            .set({ state: archiveState })
            .where(eq(coldThreadArchives.threadId, fixture.thread.id))
            .run();

          const typedError = expect.objectContaining({
            body: expect.objectContaining({
              code:
                archiveState === "failed"
                  ? "restore_failed"
                  : archiveState === "cold"
                    ? "history_not_loaded"
                    : "restore_in_progress",
              retryable: true,
            }),
          });
          expect(
            mappedAppendError(fixture.db, () =>
              fixture.db.transaction((tx) =>
                appendThreadEventInTransaction(tx, append),
              ),
            ),
          ).toEqual(typedError);
          expect(
            mappedAppendError(fixture.db, () =>
              fixture.db.transaction((tx) =>
                appendThreadEventsInTransaction(tx, [append]),
              ),
            ),
          ).toEqual(typedError);
          expect(fixture.readEvents()).toEqual(retained);

          await fixture.service.recoverInterruptedRestores();
          await expect(
            restoreHistory(fixture.service, fixture.thread.id, true),
          ).resolves.toEqual({ state: "ready" });
          expect(
            fixture.db.transaction((tx) =>
              appendThreadEventInTransaction(tx, append),
            ),
          ).toBe(6);
          expect(fixture.readEvents().map((row) => row.sequence)).toEqual([
            1, 2, 3, 4, 5, 6,
          ]);
        } finally {
          await fixture.dispose();
        }
      },
    );

    it("removes unreferenced move files at startup and keeps the referenced file", async () => {
      const fixture = await createHotThreadFixture();
      try {
        await moveThread(fixture.service, fixture.thread.id);
        const archive = fixture.readArchive();
        if (archive === undefined) {
          throw new Error("Expected cold archive metadata.");
        }
        const referenced = basename(requireArchiveRelativePath(archive));
        const referencedBytes = await readFile(
          join(fixture.archiveDirectory, referenced),
        );
        const orphanPublished = `${archive.digest}-orphan.jsonl.gz`;
        const orphanPartial = ".orphan.partial";
        const unrelated = "operator-notes.txt";
        const orphanThreadDirectory = join(
          fixture.archiveDirectory,
          "..",
          "thread-without-row",
        );
        await writeFile(
          join(fixture.archiveDirectory, orphanPublished),
          referencedBytes,
        );
        await writeFile(join(fixture.archiveDirectory, orphanPartial), "partial");
        await writeFile(join(fixture.archiveDirectory, unrelated), "keep");
        await mkdir(orphanThreadDirectory);
        await writeFile(join(orphanThreadDirectory, "stale.jsonl.gz"), "stale");

        await fixture.service.recoverInterruptedMoves();

        expect((await fixture.listArchiveFiles()).sort()).toEqual(
          [referenced, unrelated].sort(),
        );
        expect(existsSync(orphanThreadDirectory)).toBe(false);
        await expect(
          restoreHistory(fixture.service, fixture.thread.id),
        ).resolves.toEqual({ state: "ready" });
      } finally {
        await fixture.dispose();
      }
    });
  });
});
