import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type {
  DbConnection,
  DbQueryConnection,
  DbTransaction,
} from "../connection.js";
import { createSpaceId } from "../ids.js";
import type { DbNotifier } from "../notifier.js";
import {
  events,
  projects,
  spaces,
  spaceThreadSummaries,
  threads,
} from "../schema.js";
import { isSqliteForeignKeyConstraint } from "../sqlite-errors.js";
import { notifyThreadSectionListChanged } from "./thread-sections.js";

export { createSpaceId };

type SpaceWriteConnection = DbConnection | DbTransaction;

export type SpaceRow = typeof spaces.$inferSelect;

export interface CreateSpaceInput {
  id?: string;
  name: string;
  brief?: string;
  briefUpdatedBy?: string | null;
}

export interface UpdateSpaceInput {
  id: string;
  name?: string;
  brief?: string;
  briefUpdatedBy?: string | null;
}

export interface ThreadFamilyMember {
  id: string;
  projectId: string;
  environmentId: string | null;
  spaceId: string | null;
}

export interface DeleteSpaceInput {
  id: string;
}

export type CreateSpaceResult =
  | { status: "created"; space: SpaceRow }
  | { status: "duplicate"; space: SpaceRow };

export type UpdateSpaceResult =
  | { status: "updated"; space: SpaceRow }
  | { status: "duplicate"; space: SpaceRow }
  | { status: "not_found" };

export interface DeleteSpaceResult {
  space: SpaceRow;
  threadIds: string[];
}

export interface SpaceThreadRow {
  id: string;
  title: string | null;
  titleFallback: string | null;
  projectId: string;
  projectName: string;
  projectKind: string;
  status: typeof threads.$inferSelect.status;
  archivedAt: number | null;
  updatedAt: number;
}

export interface SpaceSummaryRow {
  threadId: string;
  summary: string;
  updatedAt: number;
}

export interface ListSpaceThreadsOptions {
  excludeThreadId?: string;
  limit?: number;
}

export function normalizeSpaceName(name: string | null | undefined): string | null {
  const normalized = (name ?? "").trim();
  return normalized.length > 0 ? normalized : null;
}

export function listSpaces(db: DbQueryConnection): SpaceRow[] {
  return db
    .select()
    .from(spaces)
    .orderBy(asc(spaces.name), asc(spaces.id))
    .all();
}

export function getSpaceById(
  db: DbQueryConnection,
  id: string,
): SpaceRow | null {
  return db.select().from(spaces).where(eq(spaces.id, id)).get() ?? null;
}

export function getSpaceByName(
  db: DbQueryConnection,
  name: string,
): SpaceRow | null {
  return db.select().from(spaces).where(eq(spaces.name, name)).get() ?? null;
}

export function createSpace(
  db: SpaceWriteConnection,
  notifier: DbNotifier,
  input: CreateSpaceInput,
): CreateSpaceResult {
  const name = normalizeSpaceName(input.name);
  if (!name) {
    throw new Error("Space name cannot be empty");
  }
  const existing = getSpaceByName(db, name);
  if (existing) {
    return { status: "duplicate", space: existing };
  }
  const now = Date.now();
  const space = db
    .insert(spaces)
    .values({
      id: input.id ?? createSpaceId(),
      name,
      brief: input.brief ?? "",
      briefUpdatedBy: input.briefUpdatedBy ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
  notifyThreadSectionListChanged(notifier);
  return { status: "created", space };
}

export function updateSpace(
  db: DbConnection,
  notifier: DbNotifier,
  input: UpdateSpaceInput,
): UpdateSpaceResult {
  const name =
    input.name === undefined ? undefined : normalizeSpaceName(input.name);
  if (name === null) {
    throw new Error("Space name cannot be empty");
  }
  return db.transaction(
    (tx) => {
      const existing = getSpaceById(tx, input.id);
      if (!existing) {
        return { status: "not_found" };
      }
      if (name !== undefined && name !== existing.name) {
        const duplicate = getSpaceByName(tx, name);
        if (duplicate && duplicate.id !== input.id) {
          return { status: "duplicate", space: duplicate };
        }
      }
      const set: Partial<typeof spaces.$inferInsert> = {
        updatedAt: Date.now(),
      };
      if (name !== undefined) set.name = name;
      if (input.brief !== undefined) {
        set.brief = input.brief;
        set.briefUpdatedBy = input.briefUpdatedBy ?? null;
      }
      const space = tx
        .update(spaces)
        .set(set)
        .where(eq(spaces.id, input.id))
        .returning()
        .get();
      notifyThreadSectionListChanged(notifier);
      return { status: "updated", space };
    },
    { behavior: "immediate" },
  );
}

export function listThreadFamily(
  db: DbQueryConnection,
  rootId: string,
): ThreadFamilyMember[] {
  return db.all<ThreadFamilyMember>(sql`
    WITH RECURSIVE family(id) AS (
      SELECT id FROM threads WHERE id = ${rootId} AND deleted_at IS NULL
      UNION
      SELECT t.id FROM threads t JOIN family ON t.parent_thread_id = family.id
      WHERE t.deleted_at IS NULL
    )
    SELECT t.id AS id, t.project_id AS projectId,
      t.environment_id AS environmentId, t.space_id AS spaceId
    FROM threads t JOIN family ON t.id = family.id
    ORDER BY t.id = ${rootId} DESC, t.id
  `);
}

export function moveThreadFamilyToSpace(
  db: DbConnection,
  notifier: DbNotifier,
  rootId: string,
  spaceId: string | null,
): ThreadFamilyMember[] {
  const changed = db.transaction(
    (tx) => {
      const members = listThreadFamily(tx, rootId).filter(
        (member) => member.spaceId !== spaceId,
      );
      const ids = members.map((member) => member.id);
      if (ids.length === 0) {
        return members;
      }
      tx.update(threads)
        .set({ spaceId, updatedAt: Date.now() })
        .where(inArray(threads.id, ids))
        .run();
      tx.delete(spaceThreadSummaries)
        .where(inArray(spaceThreadSummaries.threadId, ids))
        .run();
      return members;
    },
    { behavior: "immediate" },
  );
  for (const member of changed) {
    notifier.notifyThread(member.id, ["title-changed"], {
      projectId: member.projectId,
    });
  }
  return changed;
}

export function deleteSpace(
  db: DbConnection,
  notifier: DbNotifier,
  input: DeleteSpaceInput,
): DeleteSpaceResult | null {
  return db.transaction(
    (tx) => {
      const space = getSpaceById(tx, input.id);
      if (!space) {
        return null;
      }
      const members = tx
        .select({ id: threads.id, projectId: threads.projectId })
        .from(threads)
        .where(eq(threads.spaceId, input.id))
        .all();
      tx.delete(spaceThreadSummaries)
        .where(
          sql`${spaceThreadSummaries.threadId} IN (SELECT ${threads.id} FROM ${threads} WHERE ${threads.spaceId} = ${input.id})`,
        )
        .run();
      tx.update(threads)
        .set({ spaceId: null, updatedAt: Date.now() })
        .where(eq(threads.spaceId, input.id))
        .run();
      tx.delete(spaces).where(eq(spaces.id, input.id)).run();
      notifyThreadSectionListChanged(notifier);
      for (const member of members) {
        notifier.notifyThread(member.id, ["title-changed"], {
          projectId: member.projectId,
        });
      }
      return { space, threadIds: members.map((member) => member.id) };
    },
    { behavior: "immediate" },
  );
}

export function listSpaceThreads(
  db: DbQueryConnection,
  spaceId: string,
  options: ListSpaceThreadsOptions = {},
): SpaceThreadRow[] {
  const query = db
    .select({
      id: threads.id,
      title: threads.title,
      titleFallback: threads.titleFallback,
      projectId: threads.projectId,
      projectName: projects.name,
      projectKind: projects.kind,
      status: threads.status,
      archivedAt: threads.archivedAt,
      updatedAt: threads.updatedAt,
    })
    .from(threads)
    .innerJoin(projects, eq(projects.id, threads.projectId))
    .where(
      and(
        eq(threads.spaceId, spaceId),
        eq(threads.visibility, "visible"),
        isNull(threads.deletedAt),
        options.excludeThreadId === undefined
          ? undefined
          : ne(threads.id, options.excludeThreadId),
      ),
    )
    .orderBy(desc(threads.updatedAt), desc(threads.id));
  return options.limit === undefined
    ? query.all()
    : query.limit(options.limit).all();
}

export function listSpaceThreadSummaries(
  db: DbQueryConnection,
  spaceId: string,
  options: ListSpaceThreadsOptions = {},
): SpaceSummaryRow[] {
  const query = db
    .select({
      threadId: spaceThreadSummaries.threadId,
      summary: spaceThreadSummaries.summary,
      updatedAt: spaceThreadSummaries.updatedAt,
    })
    .from(spaceThreadSummaries)
    .innerJoin(threads, eq(threads.id, spaceThreadSummaries.threadId))
    .where(
      and(
        eq(threads.spaceId, spaceId),
        eq(threads.visibility, "visible"),
        isNull(threads.deletedAt),
        options.excludeThreadId === undefined
          ? undefined
          : ne(threads.id, options.excludeThreadId),
      ),
    )
    .orderBy(desc(spaceThreadSummaries.updatedAt), desc(threads.id));
  return options.limit === undefined
    ? query.all()
    : query.limit(options.limit).all();
}

export interface UpsertSpaceThreadSummaryInput {
  threadId: string;
  expectedSpaceId: string;
  summary: string;
  sourceTurnSeq: number;
  outputHash: string;
}

export function getSpaceThreadSummaryState(
  db: DbQueryConnection,
  threadId: string,
): { outputHash: string; sourceTurnSeq: number } | null {
  return (
    db
      .select({
        outputHash: spaceThreadSummaries.outputHash,
        sourceTurnSeq: spaceThreadSummaries.sourceTurnSeq,
      })
      .from(spaceThreadSummaries)
      .where(eq(spaceThreadSummaries.threadId, threadId))
      .get() ?? null
  );
}

export function getLatestTurnCompletedSequence(
  db: DbQueryConnection,
  threadId: string,
): number | null {
  const row = db
    .select({ sequence: sql<number>`max(${events.sequence})` })
    .from(events)
    .where(and(eq(events.threadId, threadId), eq(events.type, "turn/completed")))
    .get();
  return row?.sequence ?? null;
}

export function upsertSpaceThreadSummary(
  db: DbConnection,
  input: UpsertSpaceThreadSummaryInput,
): boolean {
  try {
    const result = db.run(sql`
      INSERT INTO ${spaceThreadSummaries}
        (thread_id, summary, source_turn_seq, output_hash, updated_at)
      SELECT ${input.threadId}, ${input.summary}, ${input.sourceTurnSeq},
        ${input.outputHash}, ${Date.now()}
      WHERE EXISTS (
        SELECT 1 FROM ${threads}
        WHERE ${threads.id} = ${input.threadId}
          AND ${threads.spaceId} = ${input.expectedSpaceId}
      )
      ON CONFLICT (thread_id) DO UPDATE SET
        summary = excluded.summary,
        source_turn_seq = excluded.source_turn_seq,
        output_hash = excluded.output_hash,
        updated_at = excluded.updated_at
      WHERE excluded.source_turn_seq > ${spaceThreadSummaries.sourceTurnSeq}
    `);
    return result.changes > 0;
  } catch (error) {
    if (error instanceof Error && isSqliteForeignKeyConstraint(error)) {
      return false;
    }
    throw error;
  }
}
