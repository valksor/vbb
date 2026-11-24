import {
  deletePluginKvValue,
  deleteQueuedThreadMessageInTransaction,
  getProject,
  getQueuedThreadMessage,
  getThread,
  patchThreadPluginMetadata,
  setPluginKvValue,
  type DbConnection,
} from "@bb/db";
import {
  validatePluginMetadata,
  type JsonObject,
  type ThreadQueuedMessage,
} from "@bb/domain";
import { z } from "zod";
import type { PluginRpcMethodContract } from "@get-bb/plugin-sdk";
import { sliceUtf16Head } from "@bb/text-utils";
import { toThreadQueuedMessage } from "../threads/thread-queued-messages.js";

type Descriptor = NonNullable<
  PluginRpcMethodContract["experimental_threadPreferenceApproval"]
>;
type Thread = NonNullable<ReturnType<typeof getThread>>;

export type ThreadPreferenceApproval = object;

const inputSchema = z
  .object({ threadId: z.string().min(1), skipAutoReview: z.boolean() })
  .strict();
const patchSchema = z
  .object({
    set: z.unknown(),
    remove: z.array(z.string()),
    removeDeferral: z.boolean(),
    cancelQueuedEntryIds: z.array(z.string().min(1)).max(2).optional(),
    onQueueCancellation: z
      .object({
        entryId: z.string().min(1),
        set: z.unknown(),
        remove: z.array(z.string()),
      })
      .strict()
      .optional(),
  })
  .strict();

function eligible(thread: Thread | null): thread is Thread {
  return (
    thread !== null &&
    thread.visibility === "visible" &&
    thread.deletedAt === null &&
    thread.archivedAt === null &&
    thread.environmentId !== null &&
    thread.parentThreadId === null &&
    thread.originPluginId === null
  );
}

function sameTarget(a: Thread, b: Thread): boolean {
  return (
    a.id === b.id &&
    a.projectId === b.projectId &&
    a.environmentId === b.environmentId &&
    a.parentThreadId === b.parentThreadId &&
    a.originKind === b.originKind &&
    a.originPluginId === b.originPluginId &&
    a.visibility === b.visibility &&
    a.deletedAt === b.deletedAt &&
    a.archivedAt === b.archivedAt
  );
}

export function createThreadPreferenceApprovals(
  db: DbConnection,
  onCancelled?: (threadId: string, entries: ThreadQueuedMessage[]) => void,
) {
  const claims = new WeakMap<
    object,
    {
      pluginId: string;
      owner: object;
      handler: object;
      input: z.infer<typeof inputSchema>;
      descriptor: Descriptor;
      thread: Thread;
      isCurrent: () => boolean;
      onCommitted?: () => void;
      claimed: boolean;
      committed: boolean;
      active: boolean;
    }
  >();

  function current(claim: NonNullable<ReturnType<typeof claims.get>>): boolean {
    if (!claim.active) return false;
    try {
      if (claim.isCurrent()) return true;
    } catch {
      claim.active = false;
      return false;
    }
    claim.active = false;
    return false;
  }

  return {
    prepare(args: {
      pluginId: string;
      owner: object;
      handler: object;
      input: unknown;
      descriptor: Descriptor;
      isCurrent: () => boolean;
      onCommitted?: () => void;
    }) {
      const input = Object.freeze(inputSchema.parse(args.input));
      const descriptor = Object.freeze({ ...args.descriptor });
      const thread = getThread(db, input.threadId);
      const project = thread === null ? null : getProject(db, thread.projectId);
      if (
        !eligible(thread) ||
        project === null ||
        project.deletedAt !== null ||
        !args.isCurrent()
      )
        throw new Error("Confirm this change in BB Desktop.");
      const approval = Object.freeze({});
      const claim = {
        ...args,
        input,
        descriptor,
        thread,
        claimed: false,
        committed: false,
        active: true,
      };
      claims.set(approval, claim);
      const suffix = ` (${thread.id})`;
      const rawTitle = thread.title ?? thread.titleFallback ?? thread.id;
      const title =
        rawTitle.length + suffix.length <= 2048
          ? rawTitle + suffix
          : sliceUtf16Head(rawTitle, 2048 - suffix.length - 1) + "…" + suffix;
      return {
        approval,
        input,
        title,
        descriptor,
        isCommitted: () => claim.committed,
      };
    },
    claim(approval: ThreadPreferenceApproval, owner: object, handler: object) {
      const claim = claims.get(approval);
      if (
        !claim ||
        claim.claimed ||
        claim.owner !== owner ||
        claim.handler !== handler ||
        !current(claim)
      )
        return null;
      claim.claimed = true;
      return {
        input: claim.input,
        committed: () => claim.committed,
        close: () => {
          claim.active = false;
        },
        commit(patch: {
          set: JsonObject;
          remove: readonly string[];
          removeDeferral: boolean;
          cancelQueuedEntryIds?: readonly string[];
          onQueueCancellation?: {
            entryId: string;
            set: JsonObject;
            remove: readonly string[];
          };
        }) {
          if (!claim.active || claim.committed || !current(claim))
            throw new Error("Confirm this change in BB Desktop.");
          const parsed = patchSchema.parse(patch);
          const set = validatePluginMetadata(parsed.set);
          const extraSet =
            parsed.onQueueCancellation === undefined
              ? undefined
              : validatePluginMetadata(parsed.onQueueCancellation.set);
          const cancelled = db.transaction(
            (tx) => {
              const thread = getThread(db, claim.input.threadId);
              const project =
                thread === null ? null : getProject(db, thread.projectId);
              if (
                !current(claim) ||
                !eligible(thread) ||
                project === null ||
                project.deletedAt !== null ||
                !sameTarget(claim.thread, thread)
              )
                throw new Error("Confirm this change in BB Desktop.");
              const entries: ThreadQueuedMessage[] = [];
              if (claim.input.skipAutoReview) {
                for (const id of parsed.cancelQueuedEntryIds ?? []) {
                  const row = getQueuedThreadMessage(tx, id);
                  if (
                    !row ||
                    row.threadId !== thread.id ||
                    row.originPluginId !== claim.pluginId
                  )
                    continue;
                  const deleted = deleteQueuedThreadMessageInTransaction(
                    tx,
                    id,
                  );
                  if (deleted) entries.push(toThreadQueuedMessage(deleted));
                }
              }
              const remove = new Set(parsed.remove);
              if (
                parsed.onQueueCancellation &&
                entries.some(
                  (entry) => entry.id === parsed.onQueueCancellation!.entryId,
                )
              ) {
                for (const [key, value] of Object.entries(extraSet!)) {
                  set[key] = value;
                  remove.delete(key);
                }
                for (const key of parsed.onQueueCancellation.remove) {
                  delete set[key];
                  remove.add(key);
                }
              }
              const result = patchThreadPluginMetadata(db, {
                threadId: thread.id,
                pluginId: claim.pluginId,
                set,
                remove: [...remove],
              });
              if (!result.ok) throw new Error("pluginMetadata exceeds 256 KiB");
              const preferenceKey =
                claim.descriptor.preferenceKeyPrefix + thread.id;
              if (claim.input.skipAutoReview)
                setPluginKvValue(db, claim.pluginId, preferenceKey, "true");
              else deletePluginKvValue(db, claim.pluginId, preferenceKey);
              if (parsed.removeDeferral)
                deletePluginKvValue(
                  db,
                  claim.pluginId,
                  claim.descriptor.deferralKeyPrefix + thread.id,
                );
              return entries;
            },
            { behavior: "immediate" },
          );
          claim.committed = true;
          try {
            claim.onCommitted?.();
          } catch {}
          if (cancelled.length > 0) {
            try {
              onCancelled?.(claim.input.threadId, cancelled);
            } catch {}
          }
          return cancelled.map((entry) => entry.id);
        },
      };
    },
  };
}
