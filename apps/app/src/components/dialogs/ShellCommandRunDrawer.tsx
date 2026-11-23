import { useId, useState } from "react";
import { Button } from "@bb/shared-ui/button";
import {
  PersistentResponsiveDrawerShell,
  useResponsiveDrawerRealization,
} from "@bb/shared-ui/responsive-overlay";
import {
  RUNNABLE_SHELL_CODE_LANGUAGES,
  isRunnableShellCodeLanguage,
} from "@/components/ui/markdown-shell-command-run";

export interface ShellCommandRunPrompt {
  command: string;
  language: string | null;
}
interface ShellCommandRunDrawerProps {
  cwd: string | null;
  machineLabel: string | null;
  onConfirm: (prompt: ShellCommandRunPrompt) => void;
  onDismiss: () => void;
  prompt: ShellCommandRunPrompt | null;
  targetLabel: string | null;
  pending: boolean;
  errorMessage: string | null;
}
export function ShellCommandRunDrawer({
  cwd,
  machineLabel,
  onConfirm,
  onDismiss,
  prompt,
  targetLabel,
  pending,
  errorMessage,
}: ShellCommandRunDrawerProps) {
  const titleId = useId();
  const [lastPrompt, setLastPrompt] = useState(prompt);
  const [shell, setShell] = useState(prompt?.language ?? "");
  const [seenPrompt, setSeenPrompt] = useState(prompt);
  const { isContentRealized } = useResponsiveDrawerRealization({
    open: prompt !== null,
  });
  if (prompt !== seenPrompt) {
    setSeenPrompt(prompt);
    if (prompt !== null) {
      setLastPrompt(prompt);
      setShell(prompt.language ?? "");
    }
  }
  return (
    <PersistentResponsiveDrawerShell
      open={prompt !== null}
      onOpenChange={(open) => {
        if (!open && !pending) onDismiss();
      }}
      labelledBy={titleId}
      contentClassName="mx-auto max-w-xl"
    >
      <h2
        id={titleId}
        className="px-4 pt-4 text-sm font-semibold text-foreground"
      >
        Run in terminal
      </h2>
      {isContentRealized && lastPrompt !== null ? (
        <div className="flex min-h-0 flex-col gap-3 px-4 pb-4">
          <pre
            aria-label="Command to run"
            className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-surface-recessed px-3 py-2 font-mono text-xs text-foreground"
            role="region"
            tabIndex={0}
          >
            {lastPrompt.command}
          </pre>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <dt>Directory</dt>
            <dd className="break-words font-mono">{cwd}</dd>
            <dt>Machine</dt>
            <dd>{machineLabel}</dd>
            <dt>Terminal</dt>
            <dd>{targetLabel ?? "First available terminal"}</dd>
          </dl>
          {lastPrompt.language === null ? (
            <label className="text-xs">
              Shell
              <select
                aria-label="Shell"
                disabled={pending}
                value={shell}
                onChange={(event) => setShell(event.target.value)}
                className="ml-2 rounded border border-border bg-background p-1"
              >
                <option value="">Choose a shell</option>
                {RUNNABLE_SHELL_CODE_LANGUAGES.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="text-xs">Shell: {lastPrompt.language}</p>
          )}
          {errorMessage ? (
            <p role="alert" className="text-xs text-destructive-text">
              {errorMessage}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={onDismiss}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={pending || !isRunnableShellCodeLanguage(shell)}
              onClick={() => onConfirm({ ...lastPrompt, language: shell })}
            >
              Run in terminal
            </Button>
          </div>
        </div>
      ) : null}
    </PersistentResponsiveDrawerShell>
  );
}
