import { useCallback, useMemo, useRef, type ReactNode } from "react";
import { useAtomValue } from "jotai";
import type {
  ComposerQuickReply,
  ThreadRuntimeDisplayStatus,
} from "@bb/domain";
import {
  buildAutoFollowUpRequest,
  shouldQueueFollowUpMessage,
  type FollowUpExecutionSelection,
  type FollowUpSubmitMode,
} from "@bb/client-core";
import { ThreadQuickRepliesCard } from "@/components/promptbox/banner/ThreadQuickRepliesCard";
import { quickRepliesAtom } from "@/components/promptbox/banner/quick-replies-preference";
import { showMutationErrorToast } from "@/lib/mutation-errors";
import type { SendMessageMutationLike } from "./threadDetailMutationTypes";

interface UseQuickRepliesCardArgs {
  compactFirst: boolean;
  environmentId: string | null;
  focusBottomPluginComposer: () => void;
  followUpExecutionSelection: FollowUpExecutionSelection;
  isDefaultExecutionOptionsLoading: boolean;
  isFollowUpSubmitting: boolean;
  isHandoffSelection: boolean;
  isQueueMutationPending: boolean;
  runtimeDisplayStatus: ThreadRuntimeDisplayStatus;
  sendMessage: SendMessageMutationLike;
  sentMessageEditIsUndefined: boolean;
  setFullHistoryThreadId: (threadId: string | null) => void;
  shouldHideComposer: boolean;
  submitMode: FollowUpSubmitMode;
  threadId: string;
}

export function useQuickRepliesCard({
  compactFirst,
  environmentId,
  focusBottomPluginComposer,
  followUpExecutionSelection,
  isDefaultExecutionOptionsLoading,
  isFollowUpSubmitting,
  isHandoffSelection,
  isQueueMutationPending,
  runtimeDisplayStatus,
  sendMessage,
  sentMessageEditIsUndefined,
  setFullHistoryThreadId,
  shouldHideComposer,
  submitMode,
  threadId,
}: UseQuickRepliesCardArgs): ReactNode {
  const quickReplies = useAtomValue(quickRepliesAtom);
  const showQuickRepliesCard =
    quickReplies.length > 0 &&
    environmentId !== null &&
    !shouldHideComposer &&
    !isHandoffSelection &&
    sentMessageEditIsUndefined &&
    submitMode.kind !== "blocked";
  const isQueuingMessage = shouldQueueFollowUpMessage(runtimeDisplayStatus);
  const isOptionsLoadingBlockingSend =
    !isQueuingMessage && isDefaultExecutionOptionsLoading;
  const quickReplyDisabled =
    isFollowUpSubmitting ||
    isQueueMutationPending ||
    isOptionsLoadingBlockingSend;
  const quickReplyInFlightRef = useRef(false);
  const handleQuickReply = useCallback(
    async (reply: ComposerQuickReply) => {
      if (isOptionsLoadingBlockingSend) return;
      const request = buildAutoFollowUpRequest({
        compactFirst,
        threadId,
        input: [{ type: "text", text: reply.text, mentions: [] }],
        execution: followUpExecutionSelection,
      });
      if (!request || quickReplyInFlightRef.current) return;
      quickReplyInFlightRef.current = true;
      try {
        focusBottomPluginComposer();
        await sendMessage.mutateAsync(request);
        if (!isQueuingMessage) {
          setFullHistoryThreadId(null);
        }
      } catch (nextError) {
        showMutationErrorToast({
          error: nextError,
          fallbackMessage: isQueuingMessage
            ? "Failed to queue message"
            : "Failed to send message",
          lifecycleOperation: isQueuingMessage
            ? "queue_message"
            : "send_message",
        });
      } finally {
        quickReplyInFlightRef.current = false;
      }
    },
    [
      compactFirst,
      focusBottomPluginComposer,
      followUpExecutionSelection,
      isOptionsLoadingBlockingSend,
      isQueuingMessage,
      sendMessage,
      setFullHistoryThreadId,
      threadId,
    ],
  );
  return useMemo(
    () =>
      showQuickRepliesCard ? (
        <ThreadQuickRepliesCard
          replies={quickReplies}
          onSelect={(reply) => {
            void handleQuickReply(reply);
          }}
          action="send"
          disabled={quickReplyDisabled}
        />
      ) : null,
    [handleQuickReply, quickReplies, quickReplyDisabled, showQuickRepliesCard],
  );
}
