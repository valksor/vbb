import { useCallback, useMemo, type ReactNode } from "react";
import { useAtomValue } from "jotai";
import type { ComposerQuickReply } from "@bb/domain";
import { appendComposerDraft } from "@get-bb/plugin-sdk/internal/composer-handle";
import { ThreadQuickRepliesCard } from "@/components/promptbox/banner/ThreadQuickRepliesCard";
import { quickRepliesAtom } from "@/components/promptbox/banner/quick-replies-preference";
import { useComposerReplacement } from "@/components/promptbox/composer-provider";
import type { createCoreComposerActions } from "@/lib/plugin-composer-handle";

type CoreComposerActions = ReturnType<typeof createCoreComposerActions>;

export function useRootComposeQuickRepliesCard(
  composerActions: CoreComposerActions,
): ReactNode {
  const quickReplies = useAtomValue(quickRepliesAtom);
  const composerReplacement = useComposerReplacement();
  const handleQuickReplySelect = useCallback(
    (reply: ComposerQuickReply) => {
      composerActions.replace((current) =>
        appendComposerDraft(current, { text: reply.text, mentions: [] }, true),
      );
      composerActions.focus();
    },
    [composerActions],
  );
  return useMemo(
    () =>
      quickReplies.length > 0 && composerReplacement.kind === "plugin" ? (
        <ThreadQuickRepliesCard
          replies={quickReplies}
          onSelect={handleQuickReplySelect}
          action="insert"
          disabled={false}
        />
      ) : null,
    [composerReplacement.kind, handleQuickReplySelect, quickReplies],
  );
}
