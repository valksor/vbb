import { useCallback, useEffect, useRef, useState } from "react";
import { useUploadPromptAttachment } from "@/hooks/mutations/project-mutations";
import { BbHttpError } from "@/lib/sdk";
import type { PromptDraftAttachment } from "@bb/client-core";
import type { McpContextSnapshot } from "@bb/domain";
import type { ThreadMcpPromptChoice } from "@bb/server-contract";

interface ComposerTarget {
  key: string;
  addAttachment(attachment: PromptDraftAttachment): void;
}

interface UseThreadMcpComposerArgs {
  projectId: string;
  target: ComposerTarget | null;
}

export function useThreadMcpComposer({
  projectId,
  target,
}: UseThreadMcpComposerArgs) {
  const upload = useUploadPromptAttachment();
  const targetRef = useRef(target);
  targetRef.current = target;
  useEffect(
    () => () => {
      targetRef.current = null;
    },
    [],
  );
  const [resourcesOpen, setResourcesOpen] = useState(false);
  const [selectedPrompt, setSelectedPrompt] = useState<{
    prompt: ThreadMcpPromptChoice;
    sessionId: string;
  } | null>(null);

  const openResources = useCallback(() => setResourcesOpen(true), []);
  const openPrompt = useCallback(
    (prompt: ThreadMcpPromptChoice, sessionId: string) =>
      setSelectedPrompt({ prompt, sessionId }),
    [],
  );
  const attachContext = useCallback(
    async (context: McpContextSnapshot) => {
      const originalTarget = targetRef.current;
      if (originalTarget === null) {
        throw new Error(
          "The composer changed. Open the MCP resource or prompt again.",
        );
      }
      try {
        const file = new File([JSON.stringify(context)], "mcp-context.json", {
          type: "application/vnd.bb.mcp-context+json",
        });
        const uploaded = await upload.mutateAsync({ file, projectId });
        const currentTarget = targetRef.current;
        if (
          currentTarget === null ||
          currentTarget.key !== originalTarget.key
        ) {
          throw new Error(
            "The composer changed. Open the MCP resource or prompt again.",
          );
        }
        currentTarget.addAttachment({
          experimental_mcpContext: true,
          mimeType: uploaded.mimeType,
          name: uploaded.name,
          path: uploaded.path,
          sizeBytes: uploaded.sizeBytes,
          type: "localFile",
        });
      } catch (error) {
        if (error instanceof BbHttpError) throw error;
        if (
          error instanceof Error &&
          error.message ===
            "The composer changed. Open the MCP resource or prompt again."
        ) {
          throw error;
        }
        throw new Error("Could not attach the MCP context. Try again.");
      }
    },
    [projectId, upload],
  );

  return {
    attachContext,
    openPrompt,
    openResources,
    resourcesOpen,
    selectedPrompt,
    setResourcesOpen,
    setSelectedPrompt,
  };
}
