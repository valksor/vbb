import type { ComposerQuickReply } from "@bb/domain";
import { PromptStackCard } from "@/components/promptbox/banner/PromptStackCard";
import { PromptBannerActionButton } from "@bb/shared-ui/prompt-banner-actions";
import { Icon } from "@bb/shared-ui/icon";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@bb/shared-ui/tooltip";

interface ThreadQuickRepliesCardProps {
  replies: readonly ComposerQuickReply[];
  onSelect: (reply: ComposerQuickReply) => void;
  action: "send" | "insert";
  disabled: boolean;
}

function chipAriaLabel(
  reply: ComposerQuickReply,
  action: "send" | "insert",
): string {
  const verb = action === "send" ? "Send" : "Insert";
  return reply.label !== undefined && reply.label !== reply.text
    ? `${verb} “${reply.label}”: ${reply.text}`
    : `${verb} “${reply.text}”`;
}

export function ThreadQuickRepliesCard({
  replies,
  onSelect,
  action,
  disabled,
}: ThreadQuickRepliesCardProps) {
  if (replies.length === 0) return null;
  return (
    <PromptStackCard className="overflow-hidden">
      <div className="flex min-h-8 flex-nowrap items-center gap-1.5 overflow-x-auto px-3 py-1.5 text-xs">
        <TooltipProvider delayDuration={300}>
          {replies.map((reply, index) => (
            <Tooltip key={index}>
              <TooltipTrigger asChild>
                <PromptBannerActionButton
                  className="shrink-0 gap-1 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 aria-disabled:hover:bg-background aria-disabled:hover:text-muted-foreground"
                  aria-label={chipAriaLabel(reply, action)}
                  aria-disabled={disabled || undefined}
                  onClick={() => {
                    if (!disabled) onSelect(reply);
                  }}
                >
                  <span className="max-w-40 truncate">
                    {reply.label ?? reply.text}
                  </span>
                  {reply.label !== undefined && reply.label !== reply.text && (
                    <Icon
                      name="MoreHorizontal"
                      className="size-3 shrink-0"
                      aria-hidden
                    />
                  )}
                </PromptBannerActionButton>
              </TooltipTrigger>
              <TooltipContent className="max-h-60 max-w-80 overflow-y-auto whitespace-pre-wrap break-words">
                {reply.text}
              </TooltipContent>
            </Tooltip>
          ))}
        </TooltipProvider>
      </div>
    </PromptStackCard>
  );
}
