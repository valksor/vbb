import { useEffect, useRef, useState } from "react";
import { useLatestRef } from "@/hooks/useLatestRef";
import { Button } from "@bb/shared-ui/button";
import { sdk } from "@/lib/sdk";
import type { ThreadMcpAuthorizationInteraction } from "@bb/server-contract";
import { PendingInteractionShell } from "./PendingInteractionShell";

const message = (error: unknown) =>
  error instanceof Error ? error.message : "Request failed";

export function McpAuthorizationBanner({
  threadId,
  interaction,
  onRefresh,
  onPendingChange,
}: {
  threadId: string;
  interaction: ThreadMcpAuthorizationInteraction;
  onRefresh(): Promise<unknown>;
  onPendingChange(pending: boolean): void;
}) {
  const [authorizationUrl, setAuthorizationUrl] = useState<string | null>(null);
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<
    "start" | "cancel" | "disconnect" | null
  >(null);
  const identity = `${threadId}:${interaction.id}`;
  const identityRef = useLatestRef(identity);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const resetKey = `${interaction.id}:${interaction.state}`;
  const [seenResetKey, setSeenResetKey] = useState(resetKey);
  if (seenResetKey !== resetKey) {
    setSeenResetKey(resetKey);
    setAuthorizationUrl(null);
    setAttemptId(null);
    setError(null);
  }
  useEffect(() => {
    onPendingChange(false);
  }, [onPendingChange, resetKey]);
  const run = async (
    kind: "start" | "cancel" | "disconnect",
    operation: (isCurrent: () => boolean) => Promise<unknown>,
  ) => {
    if (action !== null) return;
    setAction(kind);
    setError(null);
    const operationIdentity = identity;
    const isCurrent = () =>
      mountedRef.current && identityRef.current === operationIdentity;
    try {
      await operation(isCurrent);
      if (isCurrent()) await onRefresh();
    } catch (cause) {
      if (isCurrent()) setError(message(cause));
    }
    if (isCurrent()) setAction(null);
  };
  const start = () =>
    void run("start", async (isCurrent) => {
      const result = await sdk.threads.experimental_mcp.auth.start({
        serverName: interaction.serverName,
        sessionId: interaction.sessionId,
        threadId,
      });
      if (result.state === "pending") {
        if (!isCurrent()) return;
        setAttemptId(result.attemptId);
        setAuthorizationUrl(result.authorizationUrl);
        onPendingChange(true);
        window.open(result.authorizationUrl, "_blank", "noopener,noreferrer");
      } else {
        if (!isCurrent()) return;
        onPendingChange(false);
      }
    });
  const cancel = () =>
    void run("cancel", async (isCurrent) => {
      const id = attemptId ?? interaction.id;
      await sdk.threads.experimental_mcp.auth.finish({
        attemptId: id,
        outcome: "cancelled",
        threadId,
      });
      if (!isCurrent()) return;
      setAuthorizationUrl(null);
      setAttemptId(null);
      onPendingChange(false);
    });
  const disconnect = () =>
    void run("disconnect", async (isCurrent) => {
      await sdk.threads.experimental_mcp.auth.disconnect({
        serverName: interaction.serverName,
        sessionId: interaction.sessionId,
        threadId,
      });
      if (isCurrent()) onPendingChange(false);
    });
  const pending = interaction.state === "pending" || authorizationUrl !== null;
  return (
    <PendingInteractionShell
      label={`Sign in to ${interaction.serverName}`}
      expandedByDefault
      errorMessage={error}
      testId="mcp-authorization-banner"
    >
      {() => (
        <div className="space-y-2">
          {interaction.state === "authorized" ? (
            <>
              <p>Connected to {interaction.serverName}.</p>
              <p>Retry your request when you are ready.</p>
              <Button disabled={action !== null} onClick={disconnect}>
                Disconnect
              </Button>
            </>
          ) : pending ? (
            <>
              <p>Complete sign-in in your browser.</p>
              {authorizationUrl ? (
                <a href={authorizationUrl} target="_blank" rel="noreferrer">
                  Open sign-in page
                </a>
              ) : null}
              <Button
                variant="ghost"
                disabled={action !== null}
                onClick={cancel}
              >
                Cancel sign-in
              </Button>
            </>
          ) : (
            <Button disabled={action !== null} onClick={start}>
              Sign in
            </Button>
          )}
        </div>
      )}
    </PendingInteractionShell>
  );
}
