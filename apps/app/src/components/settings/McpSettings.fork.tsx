import { useEffect, useId, useRef, useState } from "react";
import { BbHttpError } from "@bb/sdk/browser";
import type { McpConfigResponse } from "@bb/server-contract";
import { Button } from "@bb/shared-ui/button";
import { Textarea } from "@bb/shared-ui/textarea";
import { useUpdateMcpConfig } from "@/hooks/mutations/mcp-config.fork";
import { useMcpConfig } from "@/hooks/queries/mcp-config.fork";

export function McpSettings() {
  const query = useMcpConfig();
  return (
    <section className="space-y-3" data-settings-anchor="MCP servers">
      <div>
        <h3 className="text-sm font-semibold text-foreground">MCP servers</h3>
        <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">
          Edit the JSON configuration for MCP servers available to agents.
        </p>
      </div>
      {query.data === undefined ? (
        query.isError ? (
          <div>
            <p role="alert">Could not load MCP configuration.</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void query.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : (
          <p role="status">Loading MCP configuration…</p>
        )
      ) : (
        <McpEditor
          data={query.data}
          reload={async () => {
            const result = await query.refetch();
            return result.isError ? undefined : result.data;
          }}
        />
      )}
    </section>
  );
}

function McpEditor({
  data,
  reload,
}: {
  data: McpConfigResponse;
  reload: () => Promise<McpConfigResponse | undefined>;
}) {
  const [saved, setSaved] = useState(data);
  const [draft, setDraft] = useState(data.text);
  const [error, setError] = useState<string | null>(data.validationError);
  const [conflict, setConflict] = useState(false);
  const [success, setSuccess] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState(false);
  const saving = useRef(false);
  const reloadPending = useRef(false);
  const errorId = useId();
  const update = useUpdateMcpConfig();
  useEffect(() => {
    if (draft === saved.text && !conflict && !saving.current) {
      setSaved(data);
      setDraft(data.text);
      setError(data.validationError);
    }
  }, [data, draft, saved.text, conflict]);
  async function save() {
    if (saving.current) return;
    saving.current = true;
    setSuccess(false);
    await update
      .mutateAsync({ text: draft, expectedSha256: saved.sha256 })
      .then(
        (result) => {
          setSaved(result);
          setDraft(result.text);
          setError(null);
          setSuccess(true);
        },
        (cause: unknown) => {
          if (cause instanceof BbHttpError && cause.status === 409) {
            setConflict(true);
            setError(
              "MCP configuration changed outside this editor. Reload it before saving.",
            );
          } else if (cause instanceof BbHttpError && cause.status === 400) {
            setError(cause.message);
          } else setError("Could not save MCP configuration.");
        },
      )
      .finally(() => {
        saving.current = false;
      });
  }
  async function reloadConfig() {
    if (reloadPending.current) return;
    reloadPending.current = true;
    setReloading(true);
    setReloadError(false);
    await reload()
      .then((result) => {
        if (result === undefined) {
          setReloadError(true);
          return;
        }
        setSaved(result);
        setDraft(result.text);
        setConflict(false);
        setError(result.validationError);
        setSuccess(false);
      })
      .finally(() => {
        reloadPending.current = false;
        setReloading(false);
      });
  }
  return (
    <div className="space-y-3 rounded-lg border border-border bg-card px-4 py-3.5">
      <Textarea
        aria-label="MCP JSON configuration"
        aria-describedby={error ? errorId : undefined}
        aria-invalid={error !== null}
        disabled={update.isPending || reloading}
        className="min-h-40 w-full resize-y overflow-auto font-mono text-xs"
        value={draft}
        onChange={(event) => {
          setDraft(event.target.value);
          if (!conflict) setError(null);
          setSuccess(false);
        }}
      />
      <p className="text-xs leading-snug text-subtle-foreground">
        Changes apply the next time a thread prepares its MCP session. Running
        sessions are not restarted by Save.
      </p>
      {error && (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {reloadError && (
        <p role="alert" className="text-xs text-destructive">
          Could not load MCP configuration.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {conflict && (
          <Button
            variant="outline"
            size="sm"
            disabled={reloading}
            onClick={() => void reloadConfig()}
          >
            Reload configuration
          </Button>
        )}
        <Button
          variant="outline"
          size="sm"
          disabled={update.isPending || reloading || draft === saved.text}
          onClick={() => {
            setDraft(saved.text);
            if (!conflict) setError(saved.validationError);
            setSuccess(false);
          }}
        >
          Discard changes
        </Button>
        <Button
          size="sm"
          disabled={
            update.isPending ||
            reloading ||
            conflict ||
            (saved.sha256 !== null && draft === saved.text)
          }
          onClick={() => void save()}
        >
          {update.isPending ? "Saving…" : "Save"}
        </Button>
        <span role="status" className="text-xs">
          {success ? "Saved" : ""}
        </span>
      </div>
    </div>
  );
}
