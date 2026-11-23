import { useMemo, useRef, useState, type ReactNode } from "react";
import { isAbsoluteHostPath } from "@bb/domain";
import {
  ShellCommandRunDrawer,
  type ShellCommandRunPrompt,
} from "@/components/dialogs/ShellCommandRunDrawer";
import {
  isRunnableShellCodeLanguage,
  type MarkdownShellCommandRunner,
} from "@/components/ui/markdown-shell-command-run";
import { getMutationErrorMessage } from "@/lib/mutation-errors";
import { useTerminalHandoffMutations } from "@/hooks/mutations/terminal-handoff-mutations.fork";

interface UseShellCommandRunArgs {
  threadId: string;
  machineLabel: string | null;
  preferredTarget?: { id: string; label: string } | null;
  workspacePreviewRootPath: string | null;
}
export function useShellCommandRun({
  threadId,
  machineLabel,
  preferredTarget,
  workspacePreviewRootPath,
}: UseShellCommandRunArgs): {
  drawer: ReactNode;
  shellCommandRunner: MarkdownShellCommandRunner | null;
} {
  const [prompt, setPrompt] = useState<ShellCommandRunPrompt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const guard = useRef(false);
  const handoffId = useRef<string | null>(null);
  const mutations = useTerminalHandoffMutations(threadId);
  const shellCommandRunner = useMemo(
    () =>
      !threadId ||
      !workspacePreviewRootPath ||
      !isAbsoluteHostPath(workspacePreviewRootPath)
        ? null
        : (code: string, language: string | null) => {
            handoffId.current = null;
            setError(null);
            setPrompt({ command: code, language });
          },
    [threadId, workspacePreviewRootPath],
  );
  const confirm = async (value: ShellCommandRunPrompt) => {
    if (
      guard.current ||
      !workspacePreviewRootPath ||
      !isRunnableShellCodeLanguage(value.language)
    )
      return;
    guard.current = true;
    setPending(true);
    setError(null);
    let fallbackMessage = "Could not create the terminal handoff.";
    const targetArgs = preferredTarget ? { targetId: preferredTarget.id } : {};
    try {
      if (handoffId.current === null) {
        const created = await mutations.create.mutateAsync({
          threadId,
          command: value.command,
          language: value.language,
          cwd: workspacePreviewRootPath,
          reason: "Run this command from the conversation.",
        });
        handoffId.current = created.id;
        setPrompt({
          command: created.payload.command,
          language: created.payload.language,
        });
      }
      fallbackMessage = "Could not open the terminal.";
      await mutations.launch.mutateAsync({
        handoffId: handoffId.current,
        ...targetArgs,
      });
      setPrompt(null);
    } catch (cause) {
      setError(getMutationErrorMessage({ error: cause, fallbackMessage }));
    }
    guard.current = false;
    setPending(false);
  };
  return {
    shellCommandRunner,
    drawer: (
      <ShellCommandRunDrawer
        cwd={workspacePreviewRootPath}
        machineLabel={machineLabel}
        targetLabel={preferredTarget?.label ?? null}
        prompt={prompt}
        pending={pending}
        errorMessage={error}
        onConfirm={(value) => {
          void confirm(value);
        }}
        onDismiss={() => setPrompt(null)}
      />
    ),
  };
}
