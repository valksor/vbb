import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@bb/shared-ui/button";
import { PersistentResponsiveDrawerShell } from "@bb/shared-ui/responsive-overlay";
import { sdk } from "@/lib/sdk";
import type { McpContextSnapshot } from "@bb/domain";

const isAbort = (error: unknown) =>
  error instanceof DOMException && error.name === "AbortError";
const message = (error: unknown) =>
  error instanceof Error ? error.message : "Request failed";

export function McpResourceDrawer({
  threadId,
  open,
  onOpenChange,
  onAttach,
}: {
  threadId: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  onAttach(context: McpContextSnapshot): Promise<void>;
}) {
  const [search, setSearch] = useState("");
  const [snapshot, setSnapshot] = useState<McpContextSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  const resetKey = `${threadId}:${open ? "open" : "closed"}`;
  const [seenResetKey, setSeenResetKey] = useState(resetKey);
  if (seenResetKey !== resetKey) {
    setSeenResetKey(resetKey);
    setSnapshot(null);
    setError(null);
    setReading(false);
  }
  const reset = () => {
    sequence.current += 1;
    controller.current?.abort();
    controller.current = null;
    setSnapshot(null);
    setError(null);
    setReading(false);
  };
  const catalog = useQuery({
    queryKey: ["thread", threadId, "mcp-resources"],
    queryFn: ({ signal }) =>
      sdk.threads.experimental_mcp.resources.list({ signal, threadId }),
    enabled: open,
  });
  useEffect(() => {
    return () => {
      sequence.current += 1;
      controller.current?.abort();
      controller.current = null;
    };
  }, [resetKey]);
  const matches = useMemo(() => {
    const includes = (value: string | null) =>
      value?.toLowerCase().includes(search.toLowerCase()) === true;
    return {
      resources: (catalog.data?.resources ?? []).filter(
        (item) =>
          includes(item.title) ||
          includes(item.name) ||
          includes(item.uri) ||
          includes(item.serverName),
      ),
      templates: (catalog.data?.resourceTemplates ?? []).filter(
        (item) =>
          includes(item.title) ||
          includes(item.name) ||
          includes(item.uriTemplate) ||
          includes(item.serverName),
      ),
    };
  }, [catalog.data, search]);
  const read = async (
    args: Parameters<typeof sdk.threads.experimental_mcp.resources.read>[0],
  ) => {
    controller.current?.abort();
    const next = new AbortController();
    const id = ++sequence.current;
    controller.current = next;
    setError(null);
    setReading(true);
    try {
      const result = await sdk.threads.experimental_mcp.resources.read({
        ...args,
        signal: next.signal,
      });
      if (sequence.current === id) setSnapshot(result);
    } catch (cause) {
      if (sequence.current === id && !isAbort(cause)) setError(message(cause));
    }
    if (sequence.current === id) setReading(false);
  };
  const attach = async () => {
    if (snapshot === null || attaching) return;
    setError(null);
    setAttaching(true);
    try {
      await onAttach(snapshot);
      onOpenChange(false);
    } catch (cause) {
      setError(message(cause));
    }
    setAttaching(false);
  };
  const close = () => {
    reset();
    onOpenChange(false);
  };
  return (
    <PersistentResponsiveDrawerShell
      open={open}
      onOpenChange={close}
      srLabel="MCP resources"
    >
      <div className="flex h-full flex-col gap-3 p-4">
        <h2 className="text-base font-medium">MCP resources</h2>
        <input
          aria-label="Search resources"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="rounded-md border border-border px-3 py-2"
        />
        {catalog.isError ? <p>{message(catalog.error)}</p> : null}
        {error ? <p>{error}</p> : null}
        {snapshot ? (
          <div className="space-y-2">
            <h3 className="font-medium">Preview</h3>
            <ResourcePreview snapshot={snapshot} />
            <Button disabled={attaching} onClick={() => void attach()}>
              Attach resource
            </Button>
            <Button variant="ghost" disabled={attaching} onClick={reset}>
              Cancel
            </Button>
          </div>
        ) : (
          <div className="space-y-3 overflow-auto">
            <h3 className="font-medium">Resources</h3>
            {matches.resources.map((item) => (
              <button
                key={`${item.serverName}:${item.uri}`}
                type="button"
                disabled={reading}
                className="block w-full text-left"
                onClick={() =>
                  void read({
                    serverName: item.serverName,
                    sessionId: catalog.data?.sessionId ?? "",
                    threadId,
                    uri: item.uri,
                  })
                }
              >
                {item.title ?? item.name} · {item.serverName} · {item.uri}
              </button>
            ))}
            <h3 className="font-medium">Templates</h3>
            {matches.templates.map((item) => (
              <ResourceTemplate
                key={`${item.serverName}:${item.uriTemplate}`}
                item={item}
                disabled={reading}
                onRead={(variables) =>
                  void read({
                    serverName: item.serverName,
                    sessionId: catalog.data?.sessionId ?? "",
                    threadId,
                    uriTemplate: item.uriTemplate,
                    variables,
                  })
                }
              />
            ))}
            {!catalog.isLoading &&
            matches.resources.length + matches.templates.length === 0 ? (
              <p>No MCP resources are available.</p>
            ) : null}
          </div>
        )}
      </div>
    </PersistentResponsiveDrawerShell>
  );
}

function ResourcePreview({ snapshot }: { snapshot: McpContextSnapshot }) {
  if (snapshot.kind !== "resource") return null;
  return (
    <>
      {snapshot.result.contents.map((content) => (
        <section key={`${content.uri}:${content.mimeType}`}>
          <p>
            {snapshot.origin.serverName} · {content.uri} · {content.mimeType}
          </p>
          <p>{"text" in content ? content.text : "Binary content"}</p>
        </section>
      ))}
    </>
  );
}
function ResourceTemplate({
  item,
  disabled,
  onRead,
}: {
  item: {
    name: string;
    serverName: string;
    uriTemplate: string;
    variables: readonly string[];
  };
  disabled: boolean;
  onRead(variables: Record<string, string>): void;
}) {
  const [variables, setVariables] = useState<Record<string, string>>(() =>
    Object.create(null),
  );
  const complete = item.variables.every(
    (name) => variables[name] !== undefined,
  );
  return (
    <div className="space-y-2">
      <p>
        {item.name} · {item.serverName} · {item.uriTemplate}
      </p>
      {item.variables.map((name) => (
        <label key={name} className="block">
          {name}
          <input
            value={variables[name] ?? ""}
            onChange={(event) =>
              setVariables((current) =>
                Object.assign(Object.create(null), current, {
                  [name]: event.target.value,
                }),
              )
            }
            className="ml-2 rounded-md border border-border px-2"
          />
        </label>
      ))}
      <Button
        disabled={disabled || !complete}
        onClick={() => onRead(variables)}
      >
        Read resource
      </Button>
    </div>
  );
}
