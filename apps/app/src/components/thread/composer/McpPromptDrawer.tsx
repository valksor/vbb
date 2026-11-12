import { useEffect, useRef, useState } from "react";
import { Button } from "@bb/shared-ui/button";
import { PersistentResponsiveDrawerShell } from "@bb/shared-ui/responsive-overlay";
import { sdk } from "@/lib/sdk";
import type { McpContextSnapshot } from "@bb/domain";
import type { ThreadMcpPromptChoice } from "@bb/server-contract";

const isAbort = (error: unknown) =>
  error instanceof DOMException && error.name === "AbortError";
const message = (error: unknown) =>
  error instanceof Error ? error.message : "Request failed";

export function McpPromptDrawer({
  threadId,
  sessionId,
  prompt,
  onClose,
  onUse,
}: {
  threadId: string;
  sessionId: string;
  prompt: ThreadMcpPromptChoice | null;
  onClose(): void;
  onUse(context: McpContextSnapshot): Promise<void>;
}) {
  const [argumentsByName, setArgumentsByName] = useState<
    Record<string, string>
  >(() => Object.create(null));
  const [preview, setPreview] = useState<McpContextSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [using, setUsing] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  const reset = () => {
    sequence.current += 1;
    controller.current?.abort();
    controller.current = null;
    setArgumentsByName(Object.create(null));
    setPreview(null);
    setError(null);
    setResolving(false);
  };
  useEffect(
    () => reset,
    [threadId, sessionId, prompt?.serverName, prompt?.name],
  );
  useEffect(() => reset, []);
  const close = () => {
    reset();
    onClose();
  };
  const previewPrompt = async () => {
    if (!prompt || resolving) return;
    const argumentsToSend = Object.create(null) as Record<string, string>;
    for (const argument of prompt.arguments) {
      const value = argumentsByName[argument.name];
      if (value !== undefined) argumentsToSend[argument.name] = value;
      if (argument.required && value === undefined) {
        setError(`Enter a value for ${argument.name}.`);
        return;
      }
    }
    const next = new AbortController();
    const id = ++sequence.current;
    controller.current?.abort();
    controller.current = next;
    setError(null);
    setResolving(true);
    try {
      const result = await sdk.threads.experimental_mcp.prompts.resolve({
        arguments: argumentsToSend,
        name: prompt.name,
        serverName: prompt.serverName,
        sessionId,
        signal: next.signal,
        threadId,
      });
      if (sequence.current === id) setPreview(result);
    } catch (cause) {
      if (sequence.current === id && !isAbort(cause)) setError(message(cause));
    } finally {
      if (sequence.current === id) setResolving(false);
    }
  };
  const usePrompt = async () => {
    if (preview === null || using) return;
    setError(null);
    setUsing(true);
    try {
      await onUse(preview);
      close();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setUsing(false);
    }
  };
  return (
    <PersistentResponsiveDrawerShell
      open={prompt !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      srLabel="MCP prompt"
    >
      <div className="flex h-full flex-col gap-3 p-4">
        <h2 className="text-base font-medium">MCP prompt</h2>
        {preview ? (
          <>
            <h3 className="font-medium">Preview</h3>
            <PromptPreview snapshot={preview} />
            <Button disabled={using} onClick={() => void usePrompt()}>
              Use prompt
            </Button>
            <Button
              variant="ghost"
              disabled={using}
              onClick={() => {
                controller.current?.abort();
                setPreview(null);
              }}
            >
              Back
            </Button>
          </>
        ) : prompt ? (
          <>
            {prompt.arguments.map((argument) => (
              <label key={argument.name} className="block">
                {argument.name}{" "}
                {argument.required ? <span>Required</span> : null}
                {argument.description ? (
                  <span className="block text-sm text-muted-foreground">
                    {argument.description}
                  </span>
                ) : null}
                <input
                  value={argumentsByName[argument.name] ?? ""}
                  onChange={(event) =>
                    setArgumentsByName((current) =>
                      Object.assign(Object.create(null), current, {
                        [argument.name]: event.target.value,
                      }),
                    )
                  }
                  className="mt-1 w-full rounded-md border border-border px-3 py-2"
                />
              </label>
            ))}
            <Button disabled={resolving} onClick={() => void previewPrompt()}>
              Preview prompt
            </Button>
          </>
        ) : null}
        {error ? <p>{error}</p> : null}
        <Button variant="ghost" disabled={using} onClick={close}>
          Cancel
        </Button>
      </div>
    </PersistentResponsiveDrawerShell>
  );
}

function PromptPreview({ snapshot }: { snapshot: McpContextSnapshot }) {
  if (snapshot.kind !== "prompt") return null;
  return (
    <>
      {snapshot.result.messages.map((item, index) => (
        <section key={index}>
          <h4 className="font-medium">
            {item.role === "user" ? "User" : "Assistant"}
          </h4>
          <p>{snapshot.origin.serverName}</p>
          {item.content.type === "text" ? (
            <pre className="whitespace-pre-wrap text-xs">
              {item.content.text}
            </pre>
          ) : item.content.type === "resource_link" ? (
            <p>
              {item.content.uri} ·{" "}
              {item.content.mimeType ?? "Unknown MIME type"}
            </p>
          ) : item.content.type === "resource" ? (
            <p>
              {item.content.resource.uri} ·{" "}
              {item.content.resource.mimeType ?? "Unknown MIME type"}
              {"text" in item.content.resource
                ? ` · ${item.content.resource.text}`
                : " · Binary content"}
            </p>
          ) : (
            <p>Binary content</p>
          )}
        </section>
      ))}
    </>
  );
}
