import type { ComponentProps } from "react";
import { MarkdownPreview } from "@/components/ui/markdown-preview";
import { ShellCommandRunnerActivation } from "@/components/ui/markdown-shell-command-run.fork";

export function ShellRunMarkdownPreview({
  shellRun,
  allowUnlabelled,
  ...props
}: ComponentProps<typeof MarkdownPreview> & {
  shellRun: boolean;
  allowUnlabelled: boolean;
}) {
  return (
    <ShellCommandRunnerActivation
      enabled={shellRun}
      allowUnlabelled={allowUnlabelled}
    >
      <MarkdownPreview {...props} />
    </ShellCommandRunnerActivation>
  );
}
