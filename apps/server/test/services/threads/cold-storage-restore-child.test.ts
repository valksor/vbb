import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  coldThreadArchives,
  createConnection,
  createEnvironment,
  createProject,
  events,
  markThreadDeleted,
  noopNotifier,
  upsertHost,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import { eq } from "drizzle-orm";
import {
  isRestoreChildMessage,
  parseRestoreChildCommand,
} from "../../../src/services/threads/cold-storage-restore-ipc.js";
import type { RestoreChildStart } from "../../../src/services/threads/cold-storage-restore-ipc.js";
import { createArchivedThread } from "../../helpers/archived-thread.js";

const childEntry = fileURLToPath(
  new URL(
    "../../../src/services/threads/cold-storage-restore-child.ts",
    import.meta.url,
  ),
);

const childStderr = new WeakMap<ReturnType<typeof fork>, () => string>();

function spawnRestoreChild(): ReturnType<typeof fork> {
  const child = fork(childEntry, [], {
    cwd: join(import.meta.dirname, "../../.."),
    execArgv: ["--conditions=source", "--import", "tsx"],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  childStderr.set(child, () => stderr);
  return child;
}

function withChildStderr(
  child: ReturnType<typeof fork>,
  message: string,
): Error {
  const stderr = childStderr.get(child)?.();
  return new Error(stderr ? `${message}\nChild stderr:\n${stderr}` : message);
}

async function waitForKind(
  child: ReturnType<typeof fork>,
  kind: string,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      child.off("message", onMessage);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(
        withChildStderr(child, `Timed out waiting for child message ${kind}.`),
      );
    }, 10_000);
    const onMessage = (message: unknown) => {
      if (
        typeof message === "object" &&
        message !== null &&
        (message as { kind?: unknown }).kind === kind
      ) {
        cleanup();
        resolve(message as Record<string, unknown>);
        return;
      }
      if (
        typeof message === "object" &&
        message !== null &&
        (message as { kind?: unknown }).kind === "failed"
      ) {
        cleanup();
        reject(
          withChildStderr(child, (message as { message: string }).message),
        );
        return;
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(withChildStderr(child, error.message));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        withChildStderr(
          child,
          `Restore child exited before ${kind}: ${code ?? signal}.`,
        ),
      );
    };
    child.on("message", onMessage);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

async function waitForProgress(
  child: ReturnType<typeof fork>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      child.off("message", onMessage);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(
        withChildStderr(
          child,
          "Timed out waiting for active staging progress.",
        ),
      );
    }, 10_000);
    const onMessage = (message: unknown) => {
      if (
        typeof message === "object" &&
        message !== null &&
        (message as { kind?: unknown }).kind === "progress" &&
        typeof (message as { processedRows?: unknown }).processedRows ===
          "number" &&
        typeof (message as { totalRows?: unknown }).totalRows === "number" &&
        (message as { processedRows: number }).processedRows <
          (message as { totalRows: number }).totalRows
      ) {
        cleanup();
        resolve(message as Record<string, unknown>);
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(withChildStderr(child, error.message));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        withChildStderr(
          child,
          `Restore child exited during staging: ${code ?? signal}.`,
        ),
      );
    };
    child.on("message", onMessage);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

async function createHotRowFixture(
  variant: "identical" | "differing" | "extra",
): Promise<{
  archiveBytes: Buffer;
  archivePath: string;
  databasePath: string;
  directory: string;
  rows: Array<typeof events.$inferSelect>;
  stagingPath: string;
  start: RestoreChildStart;
  threadId: string;
}> {
  const directory = await mkdtemp(join(tmpdir(), "bb-cold-restore-hot-row-"));
  const databasePath = join(directory, "bb.db");
  const archivePath = join(directory, "archive.jsonl.gz");
  const stagingPath = join(directory, "restore-staging.db");
  const setup = createMigratedConnection();
  try {
    const host = upsertHost(setup, noopNotifier, { name: "hot row host" });
    const { project } = createProject(setup, noopNotifier, {
      name: "hot row project",
      source: { hostId: host.id, path: "/tmp/hot-row", type: "local_path" },
    });
    const environment = createEnvironment(setup, noopNotifier, {
      hostId: host.id,
      path: "/tmp/hot-row",
      projectId: project.id,
      providerOwnsPath: false,
    });
    const thread = createArchivedThread(setup, noopNotifier, {
      environmentId: environment.id,
      projectId: project.id,
      providerId: "hot-row-provider",
    });
    const before = {
      createdAt: 1,
      data: JSON.stringify({ message: "before hot row" }),
      environmentId: null,
      id: "hot-row-before",
      itemId: null,
      itemKind: null,
      parentToolCallId: null,
      providerThreadId: null,
      scopeKind: "thread" as const,
      sequence: 1,
      threadId: thread.id,
      turnId: null,
      type: "system/error" as const,
    };
    const hot = {
      createdAt: 2,
      data: JSON.stringify({
        item: {
          command: "printf 'Žā'\n",
          id: "hot-command",
          type: "commandExecution",
        },
        providerThreadId: "hot-provider-thread",
      }),
      environmentId: environment.id,
      id: "hot-row-command",
      itemId: "hot-command",
      itemKind: "commandExecution" as const,
      parentToolCallId: "hot-parent-tool",
      providerThreadId: "hot-provider-thread",
      scopeKind: "turn" as const,
      sequence: 2,
      threadId: thread.id,
      turnId: "hot-turn",
      type: "item/completed" as const,
    };
    const after = {
      ...before,
      createdAt: 3,
      data: JSON.stringify({ message: "after hot row" }),
      id: "hot-row-after",
      sequence: 3,
    };
    const rows = [before, hot, after];
    if (variant === "identical") {
      setup.insert(events).values(hot).run();
    } else if (variant === "differing") {
      setup
        .insert(events)
        .values({ ...hot, data: JSON.stringify({ changed: true }) })
        .run();
    } else {
      setup
        .insert(events)
        .values([hot, { ...after, id: "hot-row-extra", sequence: 4 }])
        .run();
    }
    const header = `${JSON.stringify({ dataVersion: 1, formatVersion: 2, threadId: thread.id })}\n`;
    const plaintext = Buffer.from(
      `${header}${rows.map((row) => `${JSON.stringify(row)}\n`).join("")}`,
    );
    const archiveBytes = gzipSync(plaintext);
    const digest = createHash("sha256").update(plaintext).digest("hex");
    const maxLineBytes = Math.max(
      Buffer.byteLength(header),
      ...rows.map((row) => Buffer.byteLength(`${JSON.stringify(row)}\n`)),
    );
    await writeFile(archivePath, archiveBytes);
    setup
      .insert(coldThreadArchives)
      .values({
        createdAt: 1,
        dataVersion: 1,
        digest,
        firstSequence: 1,
        formatVersion: 2,
        lastFailure: null,
        lastHistoryAccessAt: null,
        lastSequence: 3,
        maxLineBytes,
        movedBytes: 0,
        nextMoveAt: null,
        nextRetryAt: null,
        relativePath: "archive.jsonl.gz",
        restoredBytes: 0,
        rowCount: rows.length,
        state: "restoring",
        threadId: thread.id,
        uncompressedBytes: plaintext.length,
        updatedAt: 1,
      })
      .run();
    await writeFile(databasePath, setup.$client.serialize());
    return {
      archiveBytes,
      archivePath,
      databasePath,
      directory,
      rows,
      stagingPath,
      start: {
        archive: {
          dataVersion: 1,
          digest,
          firstSequence: 1,
          formatVersion: 2,
          lastSequence: 3,
          maxLineBytes,
          relativePath: "archive.jsonl.gz",
          rowCount: rows.length,
          threadId: thread.id,
          uncompressedBytes: plaintext.length,
        },
        archivePath,
        databasePath,
        maxPageCount: 100_000,
        stagingPath,
      },
      threadId: thread.id,
    };
  } finally {
    setup.$client.close();
  }
}

describe("cold storage restore child", () => {
  it("rejects a non-string archive digest at the IPC boundary", () => {
    expect(() =>
      parseRestoreChildCommand({
        kind: "start",
        start: {
          archive: {
            dataVersion: 1,
            digest: ["a".repeat(64)],
            firstSequence: 1,
            formatVersion: 2,
            lastSequence: 1,
            relativePath: "history.jsonl.gz",
            rowCount: 1,
            threadId: "digest-boundary-thread",
            uncompressedBytes: 1,
          },
          archivePath: "/tmp/history.jsonl.gz",
          databasePath: "/tmp/bb.db",
          maxPageCount: 1,
          stagingPath: "/tmp/restore-staging.db",
        },
      }),
    ).toThrow("Restore child received invalid start data.");
  });

  it.each([
    "formatVersion",
    "dataVersion",
    "rowCount",
    "firstSequence",
    "lastSequence",
    "uncompressedBytes",
    "maxLineBytes",
  ])("rejects malformed numeric %s at the IPC boundary", (field) => {
    const archive = {
      dataVersion: 1,
      digest: "a".repeat(64),
      firstSequence: 1,
      formatVersion: 2,
      lastSequence: 1,
      maxLineBytes: 1,
      relativePath: "history.jsonl.gz",
      rowCount: 1,
      threadId: "numeric-boundary-thread",
      uncompressedBytes: 1,
    };
    const parse = (value: unknown) =>
      parseRestoreChildCommand({
        kind: "start",
        start: {
          archive: { ...archive, [field]: value },
          archivePath: "/tmp/history.jsonl.gz",
          databasePath: "/tmp/bb.db",
          maxPageCount: 1,
          stagingPath: "/tmp/restore-staging.db",
        },
      });

    expect(() => parse(archive[field as keyof typeof archive])).not.toThrow();
    for (const malformed of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      "1",
    ]) {
      expect(() => parse(malformed)).toThrow();
    }
  });

  it("validates child result numeric boundaries", () => {
    for (const value of [
      { kind: "progress", processedRows: Number.NaN, totalRows: 1 },
      {
        kind: "progress",
        processedRows: Number.MAX_SAFE_INTEGER + 1,
        totalRows: Number.MAX_SAFE_INTEGER + 1,
      },
      { kind: "progress", processedRows: -1, totalRows: 1 },
      { kind: "progress", processedRows: 0, totalRows: 0 },
      { kind: "prepared", processedRows: 2, totalRows: 1 },
      { kind: "published", restoredRows: -1 },
    ]) {
      expect(isRestoreChildMessage(value)).toBe(false);
    }
    expect(
      isRestoreChildMessage({
        kind: "progress",
        processedRows: 0,
        totalRows: 1,
      }),
    ).toBe(true);
    expect(
      isRestoreChildMessage({
        kind: "prepared",
        processedRows: 1,
        totalRows: 1,
      }),
    ).toBe(true);
  });

  it("stages and restores a complete turn-scoped event in a real child process", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-cold-restore-child-"));
    const databasePath = join(directory, "bb.db");
    const archivePath = join(directory, "archive.jsonl.gz");
    const stagingPath = join(directory, "restore-staging.db");
    const setup = createMigratedConnection();
    let setupOpen = true;
    let child: ReturnType<typeof fork> | undefined;
    try {
      const host = upsertHost(setup, noopNotifier, {
        name: "restore child host",
      });
      const { project } = createProject(setup, noopNotifier, {
        name: "restore child project",
        source: {
          hostId: host.id,
          path: "/tmp/restore-child",
          type: "local_path",
        },
      });
      const environment = createEnvironment(setup, noopNotifier, {
        hostId: host.id,
        path: "/tmp/restore-child",
        projectId: project.id,
        providerOwnsPath: false,
      });
      const thread = createArchivedThread(setup, noopNotifier, {
        environmentId: environment.id,
        projectId: project.id,
        providerId: "restore-child-provider",
      });
      const row = {
        createdAt: 1,
        data: JSON.stringify({
          item: {
            command: "printf 'Žā'\n",
            id: "restore-child-command",
            status: "completed",
            type: "commandExecution",
          },
          providerThreadId: "restore-child-provider-thread",
        }),
        environmentId: environment.id,
        id: "restore-child-event",
        itemId: "restore-child-command",
        itemKind: "commandExecution" as const,
        parentToolCallId: "restore-child-parent-tool",
        providerThreadId: "restore-child-provider-thread",
        scopeKind: "turn" as const,
        sequence: 1,
        threadId: thread.id,
        turnId: "restore-child-turn",
        type: "item/completed" as const,
      };
      const plaintext = Buffer.from(
        `${JSON.stringify({ dataVersion: 1, formatVersion: 2, threadId: thread.id })}\n${JSON.stringify(row)}\n`,
      );
      const digest = createHash("sha256").update(plaintext).digest("hex");
      await writeFile(archivePath, gzipSync(plaintext));
      setup
        .insert(coldThreadArchives)
        .values({
          createdAt: 1,
          dataVersion: 1,
          digest,
          firstSequence: 1,
          formatVersion: 2,
          lastFailure: null,
          lastHistoryAccessAt: null,
          lastSequence: 1,
          maxLineBytes: Math.max(
            Buffer.byteLength(
              `${JSON.stringify({ dataVersion: 1, formatVersion: 2, threadId: thread.id })}\n`,
            ),
            Buffer.byteLength(`${JSON.stringify(row)}\n`),
          ),
          movedBytes: 0,
          nextMoveAt: null,
          nextRetryAt: null,
          relativePath: "archive.jsonl.gz",
          restoredBytes: 0,
          rowCount: 1,
          state: "restoring",
          threadId: thread.id,
          uncompressedBytes: plaintext.length,
          updatedAt: 1,
        })
        .run();
      await writeFile(databasePath, setup.$client.serialize());
      setup.$client.close();
      setupOpen = false;

      child = fork(childEntry, [], {
        cwd: join(import.meta.dirname, "../../.."),
        execArgv: ["--conditions=source", "--import", "tsx"],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      const prepared = waitForKind(child, "prepared");
      child.send({
        kind: "start",
        start: {
          archive: {
            dataVersion: 1,
            digest,
            firstSequence: 1,
            formatVersion: 2,
            lastSequence: 1,
            maxLineBytes: Math.max(
              Buffer.byteLength(
                `${JSON.stringify({ dataVersion: 1, formatVersion: 2, threadId: thread.id })}\n`,
              ),
              Buffer.byteLength(`${JSON.stringify(row)}\n`),
            ),
            relativePath: "archive.jsonl.gz",
            rowCount: 1,
            threadId: thread.id,
            uncompressedBytes: plaintext.length,
          },
          archivePath,
          databasePath,
          maxPageCount: 10_000,
          stagingPath,
        },
      });
      await expect(prepared).resolves.toMatchObject({
        processedRows: 1,
        totalRows: 1,
      });
      const childExit = once(child, "exit");
      child.send({ kind: "publish" });
      await expect(waitForKind(child, "published")).resolves.toMatchObject({
        restoredRows: 1,
      });
      await expect(childExit).resolves.toEqual([0, null]);
      expect(existsSync(stagingPath)).toBe(false);

      const restored = createConnection(databasePath);
      try {
        expect(
          restored.select().from(events).where(eq(events.id, row.id)).get(),
        ).toEqual(row);
        expect(
          restored
            .select({ state: coldThreadArchives.state })
            .from(coldThreadArchives)
            .where(eq(coldThreadArchives.threadId, thread.id))
            .get(),
        ).toEqual({ state: "hot" });
      } finally {
        restored.$client.close();
      }
    } finally {
      if (child?.exitCode === null) {
        const exit = once(child, "exit");
        child.kill();
        await exit;
      }
      if (setupOpen) setup.$client.close();
      await rm(directory, { force: true, recursive: true });
    }
  }, 15_000);

  it("removes staging data before the child exits after staging failure", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "bb-cold-restore-child-failure-"),
    );
    const archivePath = join(directory, "invalid.jsonl.gz");
    const stagingPath = join(directory, "restore-staging.db");
    let child: ReturnType<typeof fork> | undefined;
    try {
      child = fork(childEntry, [], {
        cwd: join(import.meta.dirname, "../../.."),
        execArgv: ["--conditions=source", "--import", "tsx"],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      await writeFile(archivePath, gzipSync(Buffer.from("not-json\n")));
      const childExit = once(child, "exit");
      const failure = waitForKind(child, "failed");
      child.send({
        kind: "start",
        start: {
          archive: {
            dataVersion: 1,
            digest: createHash("sha256").update("not-json\n").digest("hex"),
            firstSequence: 1,
            formatVersion: 2,
            lastSequence: 1,
            maxLineBytes: 9,
            relativePath: "invalid.jsonl.gz",
            rowCount: 1,
            threadId: "restore-child-failure-thread",
            uncompressedBytes: 9,
          },
          archivePath,
          databasePath: join(directory, "unused.db"),
          maxPageCount: 10_000,
          stagingPath,
        },
      });
      await expect(failure).resolves.toMatchObject({ kind: "failed" });
      await expect(childExit).resolves.toEqual([0, null]);
      expect(existsSync(stagingPath)).toBe(false);
    } finally {
      if (child?.exitCode === null) {
        const exit = once(child, "exit");
        child.kill();
        await exit;
      }
      await rm(directory, { force: true, recursive: true });
    }
  }, 15_000);

  it("rejects a pre-existing staging file without removing its bytes", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "bb-cold-restore-existing-"),
    );
    const stagingPath = join(directory, "restore-staging.db");
    const original = Buffer.from("preserve-existing-staging");
    const child = fork(childEntry, [], {
      cwd: join(import.meta.dirname, "../../.."),
      execArgv: ["--conditions=source", "--import", "tsx"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    try {
      await writeFile(stagingPath, original);
      const childExit = once(child, "exit");
      const failure = waitForKind(child, "failed");
      child.send({
        kind: "start",
        start: {
          archive: {
            dataVersion: 1,
            digest: "a".repeat(64),
            firstSequence: 1,
            formatVersion: 2,
            lastSequence: 1,
            relativePath: "history.jsonl.gz",
            rowCount: 1,
            threadId: "existing-staging-thread",
            uncompressedBytes: 1,
          },
          archivePath: join(directory, "history.jsonl.gz"),
          databasePath: join(directory, "bb.db"),
          maxPageCount: 10_000,
          stagingPath,
        },
      });
      await expect(failure).resolves.toMatchObject({ code: "EEXIST" });
      await expect(childExit).resolves.toEqual([0, null]);
      await expect(readFile(stagingPath)).resolves.toEqual(original);
    } finally {
      if (child.exitCode === null) {
        const exit = once(child, "exit");
        child.kill();
        await exit;
      }
      await rm(directory, { force: true, recursive: true });
    }
  }, 15_000);

  it("rejects publish before a start command", async () => {
    const child = fork(childEntry, [], {
      cwd: join(import.meta.dirname, "../../.."),
      execArgv: ["--conditions=source", "--import", "tsx"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    try {
      const childExit = once(child, "exit");
      const failure = waitForKind(child, "failed");
      child.send({ kind: "publish" });
      await expect(failure).resolves.toMatchObject({
        message: "Restore child received publish before staging completed.",
      });
      await expect(childExit).resolves.toEqual([0, null]);
    } finally {
      if (child.exitCode === null) {
        const exit = once(child, "exit");
        child.kill();
        await exit;
      }
    }
  }, 15_000);

  it("reuses identical hot rows and rejects differing or extra hot rows", async () => {
    for (const variant of ["identical", "differing", "extra"] as const) {
      const fixture = await createHotRowFixture(variant);
      let child: ReturnType<typeof fork> | undefined;
      try {
        const before = createConnection(fixture.databasePath);
        const beforeRows = before
          .select()
          .from(events)
          .orderBy(events.sequence)
          .all();
        const beforeArchive = before
          .select()
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, fixture.threadId))
          .get();
        before.$client.close();

        child = spawnRestoreChild();
        const prepared = waitForKind(child, "prepared");
        child.send({ kind: "start", start: fixture.start });
        await expect(prepared).resolves.toMatchObject({
          processedRows: fixture.rows.length,
          totalRows: fixture.rows.length,
        });
        const childExit = once(child, "exit");
        if (variant === "identical") {
          const published = waitForKind(child, "published");
          child.send({ kind: "publish" });
          await expect(published).resolves.toMatchObject({
            restoredRows: fixture.rows.length,
          });
          await expect(childExit).resolves.toEqual([0, null]);
          const restored = createConnection(fixture.databasePath);
          try {
            expect(
              restored.select().from(events).orderBy(events.sequence).all(),
            ).toEqual(fixture.rows);
            expect(
              restored
                .select({ state: coldThreadArchives.state })
                .from(coldThreadArchives)
                .where(eq(coldThreadArchives.threadId, fixture.threadId))
                .get(),
            ).toEqual({ state: "hot" });
          } finally {
            restored.$client.close();
          }
        } else {
          const failedPublication = waitForKind(child, "published");
          child.send({ kind: "publish" });
          await expect(failedPublication).rejects.toThrow(
            variant === "differing"
              ? "Cold archive conflicts with retained event history."
              : "Cold archive conflicts with extra hot event history.",
          );
          await expect(childExit).resolves.toEqual([0, null]);
          const after = createConnection(fixture.databasePath);
          try {
            expect(
              after.select().from(events).orderBy(events.sequence).all(),
            ).toEqual(beforeRows);
            expect(
              after
                .select()
                .from(coldThreadArchives)
                .where(eq(coldThreadArchives.threadId, fixture.threadId))
                .get(),
            ).toEqual(beforeArchive);
          } finally {
            after.$client.close();
          }
        }
        expect(await readFile(fixture.archivePath)).toEqual(
          fixture.archiveBytes,
        );
        expect(existsSync(fixture.stagingPath)).toBe(false);
        expect(existsSync(`${fixture.stagingPath}-wal`)).toBe(false);
        expect(existsSync(`${fixture.stagingPath}-shm`)).toBe(false);
      } finally {
        if (child?.exitCode === null) {
          const childExit = once(child, "exit");
          child.kill();
          await childExit;
        }
        await rm(fixture.directory, { force: true, recursive: true });
      }
    }
  }, 30_000);

  it("rejects duplicate archive event IDs before publication", async () => {
    const fixture = await createHotRowFixture("identical");
    let child: ReturnType<typeof fork> | undefined;
    try {
      const duplicateRows = [
        fixture.rows[0],
        fixture.rows[1],
        { ...fixture.rows[2], id: fixture.rows[1].id },
      ];
      const archive = fixture.start.archive;
      const header = `${JSON.stringify({ dataVersion: 1, formatVersion: 2, threadId: archive.threadId })}\n`;
      const plaintext = Buffer.from(
        `${header}${duplicateRows.map((row) => `${JSON.stringify(row)}\n`).join("")}`,
      );
      const archiveBytes = gzipSync(plaintext);
      const digest = createHash("sha256").update(plaintext).digest("hex");
      const maxLineBytes = Math.max(
        Buffer.byteLength(header),
        ...duplicateRows.map((row) =>
          Buffer.byteLength(`${JSON.stringify(row)}\n`),
        ),
      );
      await writeFile(fixture.archivePath, archiveBytes);
      const descriptor = createConnection(fixture.databasePath);
      try {
        descriptor
          .update(coldThreadArchives)
          .set({
            digest,
            maxLineBytes,
            rowCount: duplicateRows.length,
            uncompressedBytes: plaintext.length,
          })
          .where(eq(coldThreadArchives.threadId, fixture.threadId))
          .run();
      } finally {
        descriptor.$client.close();
      }
      fixture.start = {
        ...fixture.start,
        archive: {
          ...archive,
          digest,
          maxLineBytes,
          rowCount: duplicateRows.length,
          uncompressedBytes: plaintext.length,
        },
      };
      const before = createConnection(fixture.databasePath);
      const beforeRows = before
        .select()
        .from(events)
        .orderBy(events.sequence)
        .all();
      const beforeArchive = before
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, fixture.threadId))
        .get();
      before.$client.close();

      child = spawnRestoreChild();
      const childExit = once(child, "exit");
      const failed = waitForKind(child, "prepared");
      child.send({ kind: "start", start: fixture.start });
      await expect(failed).rejects.toThrow(
        "UNIQUE constraint failed: staged_events.id",
      );
      await expect(childExit).resolves.toEqual([0, null]);
      expect(await readFile(fixture.archivePath)).toEqual(archiveBytes);
      expect(existsSync(fixture.stagingPath)).toBe(false);
      expect(existsSync(`${fixture.stagingPath}-wal`)).toBe(false);
      expect(existsSync(`${fixture.stagingPath}-shm`)).toBe(false);
      const after = createConnection(fixture.databasePath);
      try {
        expect(
          after.select().from(events).orderBy(events.sequence).all(),
        ).toEqual(beforeRows);
        expect(
          after
            .select()
            .from(coldThreadArchives)
            .where(eq(coldThreadArchives.threadId, fixture.threadId))
            .get(),
        ).toEqual(beforeArchive);
      } finally {
        after.$client.close();
      }
    } finally {
      if (child?.exitCode === null) {
        const childExit = once(child, "exit");
        child.kill();
        await childExit;
      }
      await rm(fixture.directory, { force: true, recursive: true });
    }
  }, 20_000);

  it("rejects a descriptor changed after staging without inserting history", async () => {
    const fixture = await createHotRowFixture("identical");
    let child: ReturnType<typeof fork> | undefined;
    try {
      child = spawnRestoreChild();
      const prepared = waitForKind(child, "prepared");
      child.send({ kind: "start", start: fixture.start });
      await prepared;
      const changedDescriptor = createConnection(fixture.databasePath);
      try {
        changedDescriptor
          .update(coldThreadArchives)
          .set({ rowCount: fixture.start.archive.rowCount + 1 })
          .where(eq(coldThreadArchives.threadId, fixture.threadId))
          .run();
      } finally {
        changedDescriptor.$client.close();
      }
      const childExit = once(child, "exit");
      const failed = waitForKind(child, "published");
      child.send({ kind: "publish" });
      await expect(failed).rejects.toThrow(
        "Cold restore claim changed before publication.",
      );
      await expect(childExit).resolves.toEqual([0, null]);
      expect(await readFile(fixture.archivePath)).toEqual(fixture.archiveBytes);
      expect(existsSync(fixture.stagingPath)).toBe(false);
      expect(existsSync(`${fixture.stagingPath}-wal`)).toBe(false);
      expect(existsSync(`${fixture.stagingPath}-shm`)).toBe(false);
      const after = createConnection(fixture.databasePath);
      try {
        expect(
          after.select().from(events).orderBy(events.sequence).all(),
        ).toEqual([fixture.rows[1]]);
        expect(
          after
            .select({ rowCount: coldThreadArchives.rowCount })
            .from(coldThreadArchives)
            .where(eq(coldThreadArchives.threadId, fixture.threadId))
            .get(),
        ).toEqual({ rowCount: fixture.start.archive.rowCount + 1 });
      } finally {
        after.$client.close();
      }
    } finally {
      if (child?.exitCode === null) {
        const childExit = once(child, "exit");
        child.kill();
        await childExit;
      }
      await rm(fixture.directory, { force: true, recursive: true });
    }
  }, 20_000);

  it("rolls back the commit when the thread was tombstoned after staging", async () => {
    const fixture = await createHotRowFixture("identical");
    let child: ReturnType<typeof fork> | undefined;
    try {
      child = spawnRestoreChild();
      const prepared = waitForKind(child, "prepared");
      child.send({ kind: "start", start: fixture.start });
      await prepared;
      const tombstoning = createConnection(fixture.databasePath);
      try {
        markThreadDeleted(tombstoning, noopNotifier, {
          threadId: fixture.threadId,
        });
      } finally {
        tombstoning.$client.close();
      }
      const childExit = once(child, "exit");
      const failed = waitForKind(child, "published");
      child.send({ kind: "publish" });
      await expect(failed).rejects.toThrow("Cold restore thread was deleted.");
      await expect(childExit).resolves.toEqual([0, null]);
      expect(await readFile(fixture.archivePath)).toEqual(fixture.archiveBytes);
      expect(existsSync(fixture.stagingPath)).toBe(false);
      const after = createConnection(fixture.databasePath);
      try {
        expect(
          after.select().from(events).orderBy(events.sequence).all(),
        ).toEqual([fixture.rows[1]]);
        expect(
          after
            .select({
              relativePath: coldThreadArchives.relativePath,
              state: coldThreadArchives.state,
            })
            .from(coldThreadArchives)
            .where(eq(coldThreadArchives.threadId, fixture.threadId))
            .get(),
        ).toEqual({
          relativePath: fixture.start.archive.relativePath,
          state: "restoring",
        });
      } finally {
        after.$client.close();
      }
    } finally {
      if (child?.exitCode === null) {
        const childExit = once(child, "exit");
        child.kill();
        await childExit;
      }
      await rm(fixture.directory, { force: true, recursive: true });
    }
  }, 20_000);

  it("rolls back SQLITE_FULL publication and restores exactly on an unrestricted retry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-cold-restore-full-"));
    const databasePath = join(directory, "bb.db");
    const archivePath = join(directory, "archive.jsonl.gz");
    const stagingPath = join(directory, "restore-staging.db");
    const retryStagingPath = join(directory, "retry-staging.db");
    const setup = createMigratedConnection();
    let setupOpen = true;
    let constrainedChild: ReturnType<typeof fork> | undefined;
    let retryChild: ReturnType<typeof fork> | undefined;
    try {
      const host = upsertHost(setup, noopNotifier, {
        name: "restore full host",
      });
      const { project } = createProject(setup, noopNotifier, {
        name: "restore full project",
        source: {
          hostId: host.id,
          path: "/tmp/restore-full",
          type: "local_path",
        },
      });
      const thread = createArchivedThread(setup, noopNotifier, {
        projectId: project.id,
        providerId: "restore-full-provider",
      });
      const retained = {
        createdAt: 1,
        data: JSON.stringify({
          providerThreadId: "restore-full-provider-thread",
        }),
        environmentId: null,
        id: "restore-full-retained",
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        providerThreadId: "restore-full-provider-thread",
        scopeKind: "thread" as const,
        sequence: 1,
        threadId: thread.id,
        turnId: null,
        type: "thread/identity" as const,
      };
      setup.insert(events).values(retained).run();
      const pageCount = setup.$client.pragma("page_count", {
        simple: true,
      }) as number;
      const pageSize = setup.$client.pragma("page_size", {
        simple: true,
      }) as number;
      const large = {
        createdAt: 3,
        data: JSON.stringify({
          message: "x".repeat(pageCount * pageSize + pageSize * 4),
        }),
        environmentId: null,
        id: "restore-full-large",
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        providerThreadId: null,
        scopeKind: "thread" as const,
        sequence: 3,
        threadId: thread.id,
        turnId: null,
        type: "system/error" as const,
      };
      const missing = {
        createdAt: 2,
        data: JSON.stringify({ message: "must roll back before full" }),
        environmentId: null,
        id: "restore-full-small",
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        providerThreadId: null,
        scopeKind: "thread" as const,
        sequence: 2,
        threadId: thread.id,
        turnId: null,
        type: "system/error" as const,
      };
      const rows = [retained, missing, large];
      const header = `${JSON.stringify({ dataVersion: 1, formatVersion: 2, threadId: thread.id })}\n`;
      const plaintext = Buffer.from(
        `${header}${rows.map((row) => `${JSON.stringify(row)}\n`).join("")}`,
      );
      const digest = createHash("sha256").update(plaintext).digest("hex");
      const maxLineBytes = Math.max(
        Buffer.byteLength(header),
        ...rows.map((row) => Buffer.byteLength(`${JSON.stringify(row)}\n`)),
      );
      const archiveBytes = gzipSync(plaintext);
      await writeFile(archivePath, archiveBytes);
      setup
        .insert(coldThreadArchives)
        .values({
          createdAt: 1,
          dataVersion: 1,
          digest,
          firstSequence: 1,
          formatVersion: 2,
          lastFailure: null,
          lastHistoryAccessAt: null,
          lastSequence: 3,
          maxLineBytes,
          movedBytes: 0,
          nextMoveAt: null,
          nextRetryAt: null,
          relativePath: "archive.jsonl.gz",
          restoredBytes: 0,
          rowCount: rows.length,
          state: "restoring",
          threadId: thread.id,
          uncompressedBytes: plaintext.length,
          updatedAt: 1,
        })
        .run();
      const beforeRows = setup
        .select()
        .from(events)
        .orderBy(events.sequence)
        .all();
      const beforeArchive = setup
        .select()
        .from(coldThreadArchives)
        .where(eq(coldThreadArchives.threadId, thread.id))
        .get();
      await writeFile(databasePath, setup.$client.serialize());
      setup.$client.close();
      setupOpen = false;

      constrainedChild = fork(childEntry, [], {
        cwd: join(import.meta.dirname, "../../.."),
        execArgv: ["--conditions=source", "--import", "tsx"],
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      const constrainedPrepared = waitForKind(constrainedChild, "prepared");
      constrainedChild.send({
        kind: "start",
        start: {
          archive: {
            dataVersion: 1,
            digest,
            firstSequence: 1,
            formatVersion: 2,
            lastSequence: 3,
            maxLineBytes,
            relativePath: "archive.jsonl.gz",
            rowCount: rows.length,
            threadId: thread.id,
            uncompressedBytes: plaintext.length,
          },
          archivePath,
          databasePath,
          maxPageCount: pageCount,
          stagingPath,
        },
      });
      await constrainedPrepared;
      const constrainedExit = once(constrainedChild, "exit");
      const constrainedFailure = waitForKind(constrainedChild, "failed");
      constrainedChild.send({ kind: "publish" });
      await expect(constrainedFailure).resolves.toMatchObject({
        code: "SQLITE_FULL",
      });
      await expect(constrainedExit).resolves.toEqual([0, null]);
      expect(existsSync(stagingPath)).toBe(false);
      expect(existsSync(`${stagingPath}-wal`)).toBe(false);
      expect(existsSync(`${stagingPath}-shm`)).toBe(false);
      expect(await readFile(archivePath)).toEqual(archiveBytes);

      const afterFailure = createConnection(databasePath);
      try {
        expect(
          afterFailure.select().from(events).orderBy(events.sequence).all(),
        ).toEqual(beforeRows);
        expect(
          afterFailure
            .select()
            .from(coldThreadArchives)
            .where(eq(coldThreadArchives.threadId, thread.id))
            .get(),
        ).toEqual(beforeArchive);
      } finally {
        afterFailure.$client.close();
      }

      retryChild = fork(childEntry, [], {
        cwd: join(import.meta.dirname, "../../.."),
        execArgv: ["--conditions=source", "--import", "tsx"],
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      const retryPrepared = waitForKind(retryChild, "prepared");
      retryChild.send({
        kind: "start",
        start: {
          archive: {
            dataVersion: 1,
            digest,
            firstSequence: 1,
            formatVersion: 2,
            lastSequence: 3,
            maxLineBytes,
            relativePath: "archive.jsonl.gz",
            rowCount: rows.length,
            threadId: thread.id,
            uncompressedBytes: plaintext.length,
          },
          archivePath,
          databasePath,
          maxPageCount: 100_000,
          stagingPath: retryStagingPath,
        },
      });
      await retryPrepared;
      const retryExit = once(retryChild, "exit");
      const retryPublished = waitForKind(retryChild, "published");
      retryChild.send({ kind: "publish" });
      await expect(retryPublished).resolves.toMatchObject({
        restoredRows: rows.length,
      });
      await expect(retryExit).resolves.toEqual([0, null]);
      const afterRetry = createConnection(databasePath);
      try {
        expect(
          afterRetry.select().from(events).orderBy(events.sequence).all(),
        ).toEqual(rows);
        expect(
          afterRetry
            .select({ state: coldThreadArchives.state })
            .from(coldThreadArchives)
            .where(eq(coldThreadArchives.threadId, thread.id))
            .get(),
        ).toEqual({ state: "hot" });
      } finally {
        afterRetry.$client.close();
      }
    } finally {
      for (const child of [constrainedChild, retryChild]) {
        if (child?.exitCode === null) {
          const exit = once(child, "exit");
          child.kill();
          await exit;
        }
      }
      if (setupOpen) setup.$client.close();
      await rm(directory, { force: true, recursive: true });
    }
  }, 30_000);

  it("stops active staging before duplicate start and parent disconnect cleanup", async () => {
    for (const action of ["duplicate", "disconnect"] as const) {
      const directory = await mkdtemp(
        join(tmpdir(), `bb-cold-restore-${action}-`),
      );
      const databasePath = join(directory, "bb.db");
      const archivePath = join(directory, "archive.jsonl.gz");
      const stagingPath = join(directory, "restore-staging.db");
      const setup = createMigratedConnection();
      let setupOpen = true;
      let child: ReturnType<typeof fork> | undefined;
      try {
        const host = upsertHost(setup, noopNotifier, {
          name: `${action} host`,
        });
        const { project } = createProject(setup, noopNotifier, {
          name: `${action} project`,
          source: {
            hostId: host.id,
            path: `/tmp/${action}`,
            type: "local_path",
          },
        });
        const thread = createArchivedThread(setup, noopNotifier, {
          projectId: project.id,
          providerId: `${action}-provider`,
        });
        const rows = Array.from({ length: 4096 }, (_, index) => ({
          createdAt: index + 1,
          data: JSON.stringify({
            message: `${action}-${index}-${"x".repeat(512)}`,
          }),
          environmentId: null,
          id: `${action}-event-${index}`,
          itemId: null,
          itemKind: null,
          parentToolCallId: null,
          providerThreadId: null,
          scopeKind: "thread" as const,
          sequence: index + 1,
          threadId: thread.id,
          turnId: null,
          type: "system/error" as const,
        }));
        const header = `${JSON.stringify({ dataVersion: 1, formatVersion: 2, threadId: thread.id })}\n`;
        const plaintext = Buffer.from(
          `${header}${rows.map((row) => `${JSON.stringify(row)}\n`).join("")}`,
        );
        const archiveBytes = gzipSync(plaintext);
        const digest = createHash("sha256").update(plaintext).digest("hex");
        const maxLineBytes = Math.max(
          Buffer.byteLength(header),
          ...rows.map((row) => Buffer.byteLength(`${JSON.stringify(row)}\n`)),
        );
        await writeFile(archivePath, archiveBytes);
        setup
          .insert(coldThreadArchives)
          .values({
            createdAt: 1,
            dataVersion: 1,
            digest,
            firstSequence: 1,
            formatVersion: 2,
            lastFailure: null,
            lastHistoryAccessAt: null,
            lastSequence: rows.length,
            maxLineBytes,
            movedBytes: 0,
            nextMoveAt: null,
            nextRetryAt: null,
            relativePath: "archive.jsonl.gz",
            restoredBytes: 0,
            rowCount: rows.length,
            state: "restoring",
            threadId: thread.id,
            uncompressedBytes: plaintext.length,
            updatedAt: 1,
          })
          .run();
        const beforeRows = setup.select().from(events).all();
        const beforeArchive = setup
          .select()
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, thread.id))
          .get();
        await writeFile(databasePath, setup.$client.serialize());
        setup.$client.close();
        setupOpen = false;
        const start = {
          archive: {
            dataVersion: 1,
            digest,
            firstSequence: 1,
            formatVersion: 2,
            lastSequence: rows.length,
            maxLineBytes,
            relativePath: "archive.jsonl.gz",
            rowCount: rows.length,
            threadId: thread.id,
            uncompressedBytes: plaintext.length,
          },
          archivePath,
          databasePath,
          maxPageCount: 100_000,
          stagingPath,
        };
        child = spawnRestoreChild();
        const progress = waitForProgress(child);
        child.send({ kind: "start", start });
        await expect(progress).resolves.toMatchObject({
          totalRows: rows.length,
        });
        const childExit = once(child, "exit");
        if (action === "duplicate") {
          const failure = waitForKind(child, "failed");
          child.send({ kind: "start", start });
          await expect(failure).resolves.toMatchObject({ kind: "failed" });
        } else {
          child.disconnect();
        }
        await expect(childExit).resolves.toEqual([0, null]);
        expect(existsSync(stagingPath)).toBe(false);
        expect(existsSync(`${stagingPath}-wal`)).toBe(false);
        expect(existsSync(`${stagingPath}-shm`)).toBe(false);
        expect(await readFile(archivePath)).toEqual(archiveBytes);
        const after = createConnection(databasePath);
        try {
          expect(after.select().from(events).all()).toEqual(beforeRows);
          expect(
            after
              .select()
              .from(coldThreadArchives)
              .where(eq(coldThreadArchives.threadId, thread.id))
              .get(),
          ).toEqual(beforeArchive);
        } finally {
          after.$client.close();
        }
      } finally {
        if (child?.exitCode === null) {
          const exit = once(child, "exit");
          child.kill();
          await exit;
        }
        if (setupOpen) setup.$client.close();
        await rm(directory, { force: true, recursive: true });
      }
    }
  }, 45_000);
});
