import {
  createThread,
  threads,
  type DbConnection,
  type DbNotifier,
} from "@bb/db";
import { eq } from "drizzle-orm";

export function markThreadArchived(db: DbConnection, threadId: string): void {
  db.update(threads)
    .set({ archivedAt: Date.now() })
    .where(eq(threads.id, threadId))
    .run();
}

export function createArchivedThread(
  db: DbConnection,
  notifier: DbNotifier,
  input: Parameters<typeof createThread>[2],
) {
  const created = createThread(db, notifier, input);
  markThreadArchived(db, created.id);
  return created;
}
