import { useEffect, useRef, useState } from "react";
import type { FocusEvent } from "react";
import { useAtomValue, useSetAtom } from "jotai";
import {
  COMPOSER_QUICK_REPLIES_MAX_COUNT,
  COMPOSER_QUICK_REPLY_LABEL_MAX_LENGTH,
  UI_PREFERENCE_STRING_MAX_LENGTH,
  parseUiPreferenceValue,
  type ComposerQuickReply,
} from "@bb/domain";
import { Button } from "@bb/shared-ui/button";
import { Icon } from "@bb/shared-ui/icon";
import { isNonImeKey } from "@bb/shared-ui/lib/ime-keyboard";
import { Input } from "@bb/shared-ui/input";
import { Textarea } from "@bb/shared-ui/textarea";
import { quickRepliesAtom } from "@/components/promptbox/banner/quick-replies-preference";
import { SettingsWithControl } from "@/components/ui/settings-section";

interface DraftRow {
  id: number;
  text: string;
  label: string;
}

let nextDraftRowId = 0;

function newDraftRow(text: string, label: string): DraftRow {
  nextDraftRowId += 1;
  return { id: nextDraftRowId, text, label };
}

function draftFromSaved(saved: readonly ComposerQuickReply[]): DraftRow[] {
  return saved.map((reply) => newDraftRow(reply.text, reply.label ?? ""));
}

function hasText(row: DraftRow): boolean {
  return row.text.trim().length > 0;
}

function isUnsavedRow(row: DraftRow): boolean {
  return !hasText(row) && row.label.trim().length > 0;
}

function reseededDraft(
  saved: readonly ComposerQuickReply[],
  current: readonly DraftRow[],
): DraftRow[] {
  return [...draftFromSaved(saved), ...current.filter(isUnsavedRow)];
}

function committedQuickReplies(
  rows: readonly DraftRow[],
): readonly ComposerQuickReply[] | null {
  const parsed = parseUiPreferenceValue(
    "composer.quickReplies",
    rows.filter(hasText).map((row) => ({ text: row.text, label: row.label })),
  );
  return parsed.success ? parsed.value : null;
}

function rowsAfterCommit(
  rows: readonly DraftRow[],
  committed: readonly ComposerQuickReply[],
): DraftRow[] {
  let committedIndex = 0;
  const next: DraftRow[] = [];
  for (const row of rows) {
    if (hasText(row)) {
      const reply = committed[committedIndex];
      committedIndex += 1;
      if (reply !== undefined) {
        next.push({ id: row.id, text: reply.text, label: reply.label ?? "" });
      }
    } else if (isUnsavedRow(row)) {
      next.push(row);
    }
  }
  return next;
}

function sameQuickReplies(
  a: readonly ComposerQuickReply[],
  b: readonly ComposerQuickReply[],
): boolean {
  return (
    a.length === b.length &&
    a.every((reply, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        reply.text === other.text &&
        (reply.label ?? null) === (other.label ?? null)
      );
    })
  );
}

function isFocusMovingWithin(event: FocusEvent<HTMLElement>): boolean {
  return (
    event.relatedTarget instanceof Node &&
    event.currentTarget.contains(event.relatedTarget)
  );
}

const REMOTE_CHANGE_MESSAGE =
  "Quick replies changed in another window. Reload saved replies before saving your edits.";

export function QuickRepliesSetting() {
  const quickReplies = useAtomValue(quickRepliesAtom);
  const setQuickReplies = useSetAtom(quickRepliesAtom);
  const [draft, setDraft] = useState(() => draftFromSaved(quickReplies));
  const [hasRemoteChangeConflict, setHasRemoteChangeConflict] = useState(false);
  const focusedRowCountRef = useRef(0);
  const dirtyRef = useRef(false);
  const syncedRef = useRef<readonly ComposerQuickReply[]>([...quickReplies]);
  useEffect(() => {
    if (hasRemoteChangeConflict) return;
    if (focusedRowCountRef.current > 0) return;
    if (sameQuickReplies(quickReplies, syncedRef.current)) return;
    syncedRef.current = [...quickReplies];
    setDraft((current) => reseededDraft(quickReplies, current));
  }, [hasRemoteChangeConflict, quickReplies]);

  const commitDraft = (rows: readonly DraftRow[]) => {
    const editBase = [...syncedRef.current];
    const desired = committedQuickReplies(rows);
    if (desired === null) return false;
    if (!sameQuickReplies(quickReplies, editBase)) {
      setHasRemoteChangeConflict(true);
      return false;
    }
    if (!sameQuickReplies(desired, quickReplies)) {
      try {
        setQuickReplies((current) => {
          if (sameQuickReplies(current, desired)) return [...desired];
          if (sameQuickReplies(current, editBase)) return [...desired];
          throw new Error(REMOTE_CHANGE_MESSAGE);
        });
      } catch {
        setHasRemoteChangeConflict(true);
        return false;
      }
    }
    syncedRef.current = [...desired];
    setDraft(rowsAfterCommit(rows, desired));
    setHasRemoteChangeConflict(false);
    return true;
  };
  const reseedIfRemoteChanged = () => {
    if (
      focusedRowCountRef.current === 0 &&
      !sameQuickReplies(quickReplies, syncedRef.current)
    ) {
      syncedRef.current = [...quickReplies];
      setDraft((current) => reseededDraft(quickReplies, current));
    }
  };
  const commitDirtyDraft = () => {
    const committed = committedQuickReplies(draft);
    if (committed !== null && sameQuickReplies(committed, syncedRef.current)) {
      dirtyRef.current = false;
      reseedIfRemoteChanged();
      return;
    }
    if (commitDraft(draft)) dirtyRef.current = false;
  };
  const updateRow = (id: number, patch: Partial<DraftRow>) => {
    dirtyRef.current = true;
    setDraft(draft.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };
  const removeRow = (id: number, rowElement: Element | null) => {
    const removedRow = draft.find((row) => row.id === id);
    const next = draft.filter((row) => row.id !== id);
    const committedNext = committedQuickReplies(next);
    const unchangedFromSaved =
      committedNext !== null &&
      sameQuickReplies(committedNext, syncedRef.current);
    const textlessDuringRemoteChange =
      removedRow !== undefined &&
      !hasText(removedRow) &&
      !sameQuickReplies(quickReplies, syncedRef.current);
    if (unchangedFromSaved || textlessDuringRemoteChange) {
      setDraft(next);
      dirtyRef.current = false;
    } else {
      if (!commitDraft(next)) return;
      dirtyRef.current = false;
    }
    if (rowElement?.contains(document.activeElement)) {
      focusedRowCountRef.current = Math.max(0, focusedRowCountRef.current - 1);
    }
  };
  const reloadSavedReplies = () => {
    focusedRowCountRef.current = 0;
    dirtyRef.current = false;
    syncedRef.current = [...quickReplies];
    setDraft((current) => reseededDraft(quickReplies, current));
    setHasRemoteChangeConflict(false);
  };

  return (
    <SettingsWithControl
      label="Quick replies"
      description="Buttons above the composer. On a thread, pressing one sends it (queued while the thread runs). On the new-thread screen, it fills the composer."
      controlPlacement="below"
    >
      <div className="space-y-2">
        {hasRemoteChangeConflict && (
          <div role="alert" className="flex items-center gap-2 text-sm">
            <span>{REMOTE_CHANGE_MESSAGE}</span>
            <Button variant="outline" size="sm" onClick={reloadSavedReplies}>
              Reload saved replies
            </Button>
          </div>
        )}
        {draft.map((row, index) => (
          <div
            key={row.id}
            data-quick-reply-row=""
            className="space-y-1"
            onFocus={(event) => {
              if (isFocusMovingWithin(event)) return;
              focusedRowCountRef.current += 1;
            }}
            onBlur={(event) => {
              if (isFocusMovingWithin(event)) return;
              focusedRowCountRef.current = Math.max(
                0,
                focusedRowCountRef.current - 1,
              );
              if (dirtyRef.current) commitDirtyDraft();
              else reseedIfRemoteChanged();
            }}
            onKeyDown={(event) => {
              if (
                isNonImeKey(event, "Enter") &&
                (event.metaKey || event.ctrlKey)
              ) {
                event.preventDefault();
                if (dirtyRef.current) commitDirtyDraft();
              }
            }}
          >
            <div className="flex items-start gap-2">
              <Input
                value={row.label}
                maxLength={COMPOSER_QUICK_REPLY_LABEL_MAX_LENGTH}
                placeholder="Alias (optional)"
                aria-label={`Alias for quick reply ${index + 1}`}
                className="h-8 w-32 shrink-0"
                onChange={(event) =>
                  updateRow(row.id, { label: event.target.value })
                }
              />
              <Textarea
                value={row.text}
                rows={1}
                maxLength={UI_PREFERENCE_STRING_MAX_LENGTH}
                aria-label={`Quick reply ${index + 1}`}
                className="min-h-8 flex-1 field-sizing-content"
                onChange={(event) =>
                  updateRow(row.id, { text: event.target.value })
                }
              />
              <Button
                variant="ghost"
                size="icon"
                className="size-7 shrink-0 text-muted-foreground"
                aria-label="Remove quick reply"
                onClick={(event) =>
                  removeRow(
                    row.id,
                    event.currentTarget.closest("[data-quick-reply-row]"),
                  )
                }
              >
                <Icon name="X" className="size-4" />
              </Button>
            </div>
            {isUnsavedRow(row) && (
              <p className="text-xs text-muted-foreground">
                Not saved until it has a message.
              </p>
            )}
          </div>
        ))}
        <Button
          variant="outline"
          size="sm"
          disabled={draft.length >= COMPOSER_QUICK_REPLIES_MAX_COUNT}
          onClick={() => setDraft([...draft, newDraftRow("", "")])}
        >
          Add
        </Button>
      </div>
    </SettingsWithControl>
  );
}
