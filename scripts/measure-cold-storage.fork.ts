#!/usr/bin/env -S pnpm exec tsx
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  createConnection,
  createProject,
  createThread,
  DATABASE_INCREMENTAL_VACUUM_MAX_PAGES,
  DATABASE_INCREMENTAL_VACUUM_MIN_FREELIST_PAGES,
  deriveStoredEventItemFields,
  getDatabaseAutoVacuumMode,
  getDatabaseFreelistStats,
  insertEvents,
  migrate,
  noopNotifier,
  setColdStoragePolicy,
  startWalCheckpointer,
  upsertHost,
  type DbConnection,
} from "../packages/db/src/index.js";
import {
  parseStoredThreadEvent,
  turnScope,
} from "../packages/domain/src/index.js";
import { createColdStorageService } from "../apps/server/src/services/threads/cold-storage.js";
import {
  getColdStorageStatus,
  runColdStorageMoveSweep,
} from "../apps/server/src/services/threads/cold-storage-moves.fork.js";
import { runIncrementalVacuumAboveFreelistThreshold } from "../apps/server/src/services/system/periodic-sweeps.js";
import { buildSyntheticEvents } from "../apps/server/test/provider-corpus/synthetic-thread.js";

type InsertEventInput = Parameters<typeof insertEvents>[2][number];
type VacuumMode = "incremental" | "none";

interface Options {
  events: number;
  hugeBytes: number;
  hugeEvery: number;
  keep: boolean;
  largeBytes: number;
  largeEvery: number;
  out: string | null;
  restorePercent: number;
  threads: number;
}

interface Snapshot {
  coldDirectoryBytes: number;
  coldThreads: number;
  databaseBytes: number;
  databaseLogicalBytes: number;
  freelistBytes: number;
  hotEventBytes: number;
  hotEventRows: number;
  liveColdBytes: number;
  liveColdFiles: number;
  obsoleteBytes: number;
  obsoleteFiles: number;
  returnedBytesCounter: number;
  shmBytes: number;
  stage: string;
  walBytes: number;
}

interface Phase {
  detail: string;
  elapsedMs: number;
  name: string;
}

interface ModeResult {
  autoVacuumMode: string;
  eligibleBeforeMoves: number;
  logicalColdBytes: number;
  movedRows: number;
  mode: VacuumMode;
  phases: Phase[];
  reclaimPasses: number;
  restoredThreads: number;
  restoreFailures: number;
  snapshots: Snapshot[];
  sweepFailures: number;
  sweeps: number;
  threads: number;
  totalEventRows: number;
  warnings: number;
}

const PROVIDERS = ["codex", "claude-code", "pi", "acp-opencode"] as const;
const EXTRA_PAYLOAD_EVENTS = 24;
const MIN_EXTRA_BYTES = 200;
const MAX_EXTRA_BYTES = 32 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIB = 1024 * 1024;

function parseOptions(): Options {
  const { values } = parseArgs({
    options: {
      events: { type: "string", default: "400" },
      "huge-bytes": { type: "string", default: String(4 * MIB) },
      "huge-every": { type: "string", default: "25" },
      keep: { type: "boolean", default: false },
      "large-bytes": { type: "string", default: String(512 * 1024) },
      "large-every": { type: "string", default: "5" },
      out: { type: "string" },
      "restore-percent": { type: "string", default: "10" },
      threads: { type: "string", default: "300" },
    },
  });
  const positive = (name: string, value: string | undefined): number => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(`--${name} must be a positive integer.`);
    }
    return parsed;
  };
  return {
    events: positive("events", values.events),
    hugeBytes: positive("huge-bytes", values["huge-bytes"]),
    hugeEvery: positive("huge-every", values["huge-every"]),
    keep: values.keep === true,
    largeBytes: positive("large-bytes", values["large-bytes"]),
    largeEvery: positive("large-every", values["large-every"]),
    out: values.out ?? null,
    restorePercent: positive("restore-percent", values["restore-percent"]),
    threads: positive("threads", values.threads),
  };
}

async function fileBytes(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return 0;
    }
    throw error;
  }
}

async function directoryBytes(path: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return 0;
    }
    throw error;
  }
  let total = 0;
  for (const entry of entries) {
    const child = join(path, entry.name);
    total += entry.isDirectory()
      ? await directoryBytes(child)
      : await fileBytes(child);
  }
  return total;
}

function scalar(db: DbConnection, sql: string): number {
  const row = db.$client.prepare(sql).get() as Record<string, number | null>;
  return Number(Object.values(row)[0] ?? 0);
}

function createRandom(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

function createVocabulary(random: () => number): string[] {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  return Array.from({ length: 4_000 }, () => {
    const length = 2 + Math.floor(random() * 9);
    let word = "";
    for (let position = 0; position < length; position += 1) {
      word += letters[Math.floor(random() * letters.length)];
    }
    return word;
  });
}

function randomText(
  random: () => number,
  vocabulary: readonly string[],
  bytes: number,
): string {
  const words: string[] = [];
  let length = 0;
  while (length < bytes) {
    const word = vocabulary[Math.floor(random() * vocabulary.length)]!;
    words.push(word);
    length += word.length + 1;
    if (words.length % 12 === 0) words.push("\n");
  }
  return words.join(" ").slice(0, bytes);
}

function messageEvent(args: {
  createdAt: number;
  label: string;
  providerThreadId: string;
  sequence: number;
  text: string;
  threadId: string;
}): InsertEventInput {
  const scope = turnScope(`turn-${args.label}`);
  const data = {
    item: {
      id: `message-${args.label}`,
      text: args.text,
      type: "agentMessage",
    },
  };
  const event = parseStoredThreadEvent({
    data,
    providerThreadId: args.providerThreadId,
    scope,
    threadId: args.threadId,
    type: "item/completed",
  });
  return {
    createdAt: args.createdAt,
    data: JSON.stringify(data),
    environmentId: null,
    providerThreadId: args.providerThreadId,
    scope,
    sequence: args.sequence,
    threadId: args.threadId,
    type: "item/completed",
    ...deriveStoredEventItemFields(event),
  };
}

function seedThreads(
  db: DbConnection,
  options: Options,
): { threadIds: string[]; totalRows: number } {
  const host = upsertHost(db, noopNotifier, { name: "measure host" });
  const { project } = createProject(db, noopNotifier, {
    name: "measure cold storage",
    source: { hostId: host.id, path: "/tmp/measure-cold", type: "local_path" },
  });
  db.$client
    .prepare(
      `INSERT INTO project_attachment_backfills
        (attempted_at, input_cursor, input_id, input_sequence, phase, project_id, thread_cursor)
       VALUES (0, 0, '', 0, 'done', ?, '')`,
    )
    .run(project.id);
  const archivedBase = Date.now() - 30 * DAY_MS;
  const markArchived = db.$client.prepare(
    "UPDATE threads SET archived_at = ? WHERE id = ?",
  );
  const addCursor = db.$client.prepare(
    `INSERT INTO thread_spend_cursor
      (thread_id, provider_thread_id, last_sequence, last_total_tokens, first_sequence, history_complete)
     VALUES (?, ?, ?, 0, 1, 1)`,
  );
  const vocabulary = createVocabulary(createRandom(20_261_112));
  const threadIds: string[] = [];
  let totalRows = 0;
  for (let index = 0; index < options.threads; index += 1) {
    const random = createRandom(index + 1);
    const thread = createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: PROVIDERS[index % PROVIDERS.length]!,
      status: "idle",
    });
    const providerThreadId = `measure-provider-${index}`;
    const built = buildSyntheticEvents({
      minimumEvents: Math.max(1, options.events - EXTRA_PAYLOAD_EVENTS),
      providerThreadId,
      threadId: thread.id,
    });
    let sequence = built.length;
    const payloads: { bytes: number; label: string }[] = [];
    for (let extra = 0; extra < EXTRA_PAYLOAD_EVENTS; extra += 1) {
      const span = Math.log(MAX_EXTRA_BYTES / MIN_EXTRA_BYTES);
      payloads.push({
        bytes: Math.round(MIN_EXTRA_BYTES * Math.exp(random() * span)),
        label: `extra-${extra}`,
      });
    }
    if (index % options.largeEvery === 0) {
      payloads.push({ bytes: options.largeBytes, label: "large" });
    }
    if (index % options.hugeEvery === 0) {
      payloads.push({ bytes: options.hugeBytes, label: "huge" });
    }
    for (const payload of payloads) {
      sequence += 1;
      built.push(
        messageEvent({
          createdAt: archivedBase + sequence,
          label: payload.label,
          providerThreadId,
          sequence,
          text: randomText(random, vocabulary, payload.bytes),
          threadId: thread.id,
        }),
      );
    }
    const inserted = insertEvents(db, noopNotifier, built);
    if (inserted.insertedCount !== built.length) {
      throw new Error(
        `Inserted ${inserted.insertedCount} of ${built.length} events.`,
      );
    }
    addCursor.run(thread.id, providerThreadId, sequence);
    markArchived.run(archivedBase + index, thread.id);
    threadIds.push(thread.id);
    totalRows += built.length;
  }
  return { threadIds, totalRows };
}

async function runMode(
  mode: VacuumMode,
  options: Options,
): Promise<ModeResult> {
  const dataDir = await mkdtemp(join(tmpdir(), `bb-cold-measure-${mode}-`));
  const databasePath = join(dataDir, "bb.db");
  let warnings = 0;
  const logger = {
    debug: () => undefined,
    error: () => {
      warnings += 1;
    },
    info: () => undefined,
    warn: () => {
      warnings += 1;
    },
  };
  const db = createConnection(databasePath);
  const walCheckpointer = startWalCheckpointer({ logger });
  let coldStorage: ReturnType<typeof createColdStorageService> | null = null;
  const phases: Phase[] = [];
  const snapshots: Snapshot[] = [];
  try {
    migrate(db);
    if (mode === "none") {
      db.$client.pragma("auto_vacuum = NONE");
      db.$client.exec("VACUUM");
    }
    const actualMode = getDatabaseAutoVacuumMode(db.$client);
    if (actualMode !== mode) {
      throw new Error(`Expected auto_vacuum ${mode}, found ${actualMode}.`);
    }
    walCheckpointer.attach(db.$client);

    let started = performance.now();
    const seeded = seedThreads(db, options);
    await walCheckpointer.checkpoint(db.$client);
    db.$client.pragma("wal_checkpoint(TRUNCATE)");
    phases.push({
      detail: `${seeded.threadIds.length} threads, ${seeded.totalRows} event rows`,
      elapsedMs: performance.now() - started,
      name: "seed archived threads",
    });

    coldStorage = createColdStorageService({
      dataDir,
      databasePath,
      db,
      logger,
      notifyHistoryRewritten: () => undefined,
    });
    const service = coldStorage;
    const deps = { coldStorage: service, config: { dataDir }, db, logger };

    const snapshot = async (stage: string): Promise<Snapshot> => {
      const status = await getColdStorageStatus(deps);
      const stats = getDatabaseFreelistStats(db.$client);
      const result: Snapshot = {
        coldDirectoryBytes: await directoryBytes(join(dataDir, "cold-history")),
        coldThreads: status.coldThreadCount,
        databaseBytes: status.storage.databaseBytes,
        databaseLogicalBytes: stats.databaseBytes,
        freelistBytes: status.storage.databaseFreelistBytes,
        hotEventBytes: scalar(db, "SELECT SUM(LENGTH(data)) FROM events"),
        hotEventRows: scalar(db, "SELECT COUNT(*) FROM events"),
        liveColdBytes: status.storage.liveColdArchiveBytes,
        liveColdFiles: status.storage.liveColdArchiveFiles,
        obsoleteBytes: status.storage.obsoleteColdArchiveBytes,
        obsoleteFiles: status.storage.obsoleteColdArchiveFiles,
        returnedBytesCounter: status.returnedBytes,
        shmBytes: await fileBytes(`${databasePath}-shm`),
        stage,
        walBytes: status.storage.databaseWalBytes,
      };
      snapshots.push(result);
      return result;
    };

    await snapshot("1. before any move");
    setColdStoragePolicy(db, { enabled: true, moveAfterDays: 1 }, Date.now());
    const status = await getColdStorageStatus(deps);
    const eligibleBeforeMoves = status.eligibleCount;

    started = performance.now();
    let movedRows = 0;
    let sweeps = 0;
    let sweepFailures = 0;
    const sweepLimit = options.threads * 3 + 10;
    for (;;) {
      const result = await runColdStorageMoveSweep(
        { ...deps, reclaim: async () => undefined },
        Date.now(),
      );
      sweeps += 1;
      sweepFailures += result.failed;
      movedRows += result.moved;
      if (result.moved === 0 || sweeps >= sweepLimit) break;
    }
    phases.push({
      detail: `${sweeps} sweeps, ${movedRows} threads moved, ${sweepFailures} failures`,
      elapsedMs: performance.now() - started,
      name: "move sweeps (reclaim deferred)",
    });
    await snapshot("2. after moves, before reclamation");
    const logicalColdBytes = scalar(
      db,
      "SELECT SUM(uncompressed_bytes) FROM cold_thread_archives WHERE state = 'cold'",
    );

    started = performance.now();
    let reclaimPasses = 0;
    if (mode === "incremental") {
      for (;;) {
        const before = getDatabaseFreelistStats(db.$client);
        if (
          before.freelistCount < DATABASE_INCREMENTAL_VACUUM_MIN_FREELIST_PAGES
        ) {
          break;
        }
        await runIncrementalVacuumAboveFreelistThreshold(db.$client, {
          logFields: {},
          logger,
          walCheckpointer,
        });
        reclaimPasses += 1;
        const after = getDatabaseFreelistStats(db.$client);
        if (after.freelistCount >= before.freelistCount) break;
      }
    }
    await walCheckpointer.checkpoint(db.$client);
    db.$client.pragma("wal_checkpoint(TRUNCATE)");
    phases.push({
      detail:
        mode === "incremental"
          ? `${reclaimPasses} bounded passes of at most ${DATABASE_INCREMENTAL_VACUUM_MAX_PAGES} pages, then a WAL checkpoint`
          : "reclamation skipped because auto_vacuum is none, as the production sweep does; WAL checkpointed",
      elapsedMs: performance.now() - started,
      name: "reclaim and checkpoint",
    });
    await snapshot("3. after reclamation and WAL checkpoint");

    started = performance.now();
    const restoreTarget = Math.max(
      1,
      Math.round((seeded.threadIds.length * options.restorePercent) / 100),
    );
    let restoredThreads = 0;
    let restoreFailures = 0;
    for (const threadId of seeded.threadIds.slice(0, restoreTarget)) {
      const state = service.request(threadId);
      const final =
        state.state === "restoring"
          ? await service.waitForHistory(threadId)
          : state;
      if (final.state === "ready") restoredThreads += 1;
      else restoreFailures += 1;
    }
    phases.push({
      detail: `${restoredThreads} of ${restoreTarget} threads restored through the coordinator, ${restoreFailures} failures`,
      elapsedMs: performance.now() - started,
      name: `restore ${options.restorePercent} percent of threads`,
    });
    await snapshot(`4. after restoring ${restoredThreads} threads`);

    return {
      autoVacuumMode: actualMode,
      eligibleBeforeMoves,
      logicalColdBytes,
      mode,
      movedRows,
      phases,
      reclaimPasses,
      restoredThreads,
      restoreFailures,
      snapshots,
      sweepFailures,
      sweeps,
      threads: seeded.threadIds.length,
      totalEventRows: seeded.totalRows,
      warnings,
    };
  } finally {
    await coldStorage?.dispose();
    await walCheckpointer.stop();
    db.$client.close();
    if (!options.keep) {
      await rm(dataDir, { force: true, recursive: true });
    } else {
      console.error(`Kept ${dataDir}`);
    }
  }
}

function mib(bytes: number): string {
  return `${(bytes / MIB).toFixed(1)} MiB`;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function snapshotTable(result: ModeResult): string {
  const header =
    "| Stage | bb.db | bb.db-wal | bb.db-shm | freelist in bb.db | live cold files | live cold bytes | cold-history dir | obsolete files | obsolete bytes | hot event rows | hot event bytes | cold threads |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|";
  const rows = result.snapshots.map(
    (entry) =>
      `| ${entry.stage} | ${mib(entry.databaseBytes)} | ${mib(entry.walBytes)} | ${mib(entry.shmBytes)} | ${mib(entry.freelistBytes)} | ${entry.liveColdFiles} | ${mib(entry.liveColdBytes)} | ${mib(entry.coldDirectoryBytes)} | ${entry.obsoleteFiles} | ${mib(entry.obsoleteBytes)} | ${entry.hotEventRows} | ${mib(entry.hotEventBytes)} | ${entry.coldThreads} |`,
  );
  return [header, ...rows].join("\n");
}

function modeReport(result: ModeResult): string {
  const [before, afterMoves, afterReclaim, afterRestore] = result.snapshots as [
    Snapshot,
    Snapshot,
    Snapshot,
    Snapshot,
  ];
  const physicalReturned = before.databaseBytes - afterReclaim.databaseBytes;
  const walReturned = before.walBytes - afterReclaim.walBytes;
  const lines = [
    `### auto_vacuum = ${result.autoVacuumMode}`,
    "",
    `- Threads: ${result.threads}; event rows seeded: ${result.totalEventRows}; eligible before the first move: ${result.eligibleBeforeMoves}; threads moved: ${result.movedRows} in ${result.sweeps} sweeps (${result.sweepFailures} move failures); warnings logged: ${result.warnings}.`,
    `- Logical bytes moved (uncompressed archive bytes of cold threads): ${mib(result.logicalColdBytes)}.`,
    `- Compressed cold files written: ${mib(afterMoves.liveColdBytes)} (${afterMoves.liveColdFiles} files).`,
    `- Hot event data removed from bb.db: ${mib(before.hotEventBytes - afterMoves.hotEventBytes)} (${before.hotEventRows - afterMoves.hotEventRows} rows).`,
    `- Free pages inside bb.db after the moves: ${mib(afterMoves.freelistBytes)} (reusable, file not yet smaller: bb.db ${mib(before.databaseBytes)} to ${mib(afterMoves.databaseBytes)}).`,
    `- Physical bytes returned to disk, bb.db size before the moves minus after reclamation and checkpoint: ${mib(physicalReturned)} (${physicalReturned} bytes); WAL change: ${mib(walReturned)}.`,
    `- bb.db after reclamation: ${mib(afterReclaim.databaseBytes)}; free pages left: ${mib(afterReclaim.freelistBytes)}; reclaim passes: ${result.reclaimPasses}; the production counter returnedBytes: ${mib(afterReclaim.returnedBytesCounter)} (this script replaces the production reclaim with a no-op during the move sweeps so that the stages show separately and runs its own reclaim passes, so that counter stays at 0 here).`,
    `- After restoring ${result.restoredThreads} threads: bb.db ${mib(afterRestore.databaseBytes)}, live cold files ${afterRestore.liveColdFiles}, obsolete files pending ${afterRestore.obsoleteFiles}, hot event rows ${afterRestore.hotEventRows}.`,
  ];
  if (result.mode === "none") {
    lines.push(
      physicalReturned > 0
        ? `- RESULT: the file shrank by ${mib(physicalReturned)} although auto_vacuum is none. This contradicts the plan; investigate.`
        : `- RESULT: the file did not shrink (bb.db ${mib(before.databaseBytes)} before, ${mib(afterReclaim.databaseBytes)} after reclamation). Moving history freed ${mib(afterReclaim.freelistBytes)} of reusable pages inside the file only. Returning the space needs a separate stopped-database VACUUM after a checked complete backup.`,
    );
  }
  lines.push(
    "",
    "Phase timings:",
    "",
    "| Phase | Elapsed | Detail |",
    "|---|---|---|",
    ...result.phases.map(
      (phase) =>
        `| ${phase.name} | ${seconds(phase.elapsedMs)} | ${phase.detail} |`,
    ),
    "",
    snapshotTable(result),
  );
  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseOptions();
  const startedAt = performance.now();
  const incremental = await runMode("incremental", options);
  const none = await runMode("none", options);
  const report = [
    "# Cold storage size measurements",
    "",
    `Generated by scripts/measure-cold-storage.fork.ts with ${options.threads} archived threads of about ${options.events} events each (synthetic provider turns plus ${EXTRA_PAYLOAD_EVENTS} randomized text events of 200 B to 32 KiB), a ${mib(options.largeBytes)} message in every ${options.largeEvery}th thread and a ${mib(options.hugeBytes)} message in every ${options.hugeEvery}th thread, restoring ${options.restorePercent} percent of threads. Total run time ${seconds(performance.now() - startedAt)}.`,
    "",
    "Method: a temporary file-backed database is built through the real migrations and seeded with archived synthetic threads whose provider ids rotate through codex, claude-code, pi and acp-opencode. The synthetic turn events repeat text and compress better than real history; the randomized messages compress at a more realistic rate, so the overall compression ratio is optimistic. The policy is enabled with the 1-day minimum retention (the setting rejects 0 days); every thread was archived 30 days earlier, so the clock has run out for all of them. The real move sweep runs until no thread moves, with reclamation deferred so the effect of the moves shows separately. Then the existing bounded incremental vacuum path (bounded to 20000 pages per pass) runs repeatedly, and the WAL is checkpointed. Then the restore coordinator restores the first threads one at a time. All sizes are file sizes from stat, except the freelist, which is free pages times page size.",
    "",
    "## Incremental auto_vacuum database",
    "",
    modeReport(incremental),
    "",
    "## Auto_vacuum NONE database",
    "",
    modeReport(none),
    "",
  ].join("\n");
  console.log(report);
  if (options.out !== null) {
    await writeFile(options.out, report);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
