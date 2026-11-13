// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { mcpConfigQueryKey } from "@/hooks/queries/query-keys";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { McpSettings } from "./McpSettings.fork";

const starter = '{"mcpServers":{}}';
const revision = "a".repeat(64);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("creates the missing starter and can discard later edits", async () => {
  const harness = createQueryClientTestHarness({
    queries: { staleTime: Infinity, retry: false },
  });
  harness.queryClient.setQueryData(mcpConfigQueryKey(), {
    text: starter,
    sha256: null,
    validationError: null,
  });
  const fetcher = vi.fn(async () =>
    Response.json({ text: starter, sha256: revision, validationError: null }),
  );
  vi.stubGlobal("fetch", fetcher);
  render(<McpSettings />, { wrapper: harness.wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved");
  expect(fetcher).toHaveBeenCalledTimes(1);
  const editor = screen.getByRole("textbox", {
    name: "MCP JSON configuration",
  });
  fireEvent.change(editor, { target: { value: "changed" } });
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  expect((editor as HTMLTextAreaElement).value).toBe(starter);
});

it("retains an edited malformed draft on validation failure and query refresh", async () => {
  const harness = createQueryClientTestHarness({
    queries: { staleTime: Infinity, retry: false },
  });
  harness.queryClient.setQueryData(mcpConfigQueryKey(), {
    text: "{",
    sha256: revision,
    validationError: "invalid JSON",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json(
        { code: "invalid_mcp_config", message: "invalid JSON" },
        { status: 400 },
      ),
    ),
  );
  render(<McpSettings />, { wrapper: harness.wrapper });
  expect(screen.getByRole("alert").textContent).toBe("invalid JSON");
  const editor = screen.getByRole("textbox", {
    name: "MCP JSON configuration",
  });
  fireEvent.change(editor, { target: { value: "{broken" } });
  harness.queryClient.setQueryData(mcpConfigQueryKey(), {
    text: starter,
    sha256: "b".repeat(64),
    validationError: null,
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByRole("alert");
  expect((editor as HTMLTextAreaElement).value).toBe("{broken");
});

it("keeps a conflicting draft until explicit reload", async () => {
  const harness = createQueryClientTestHarness({
    queries: { staleTime: Infinity, retry: false },
  });
  harness.queryClient.setQueryData(mcpConfigQueryKey(), {
    text: starter,
    sha256: revision,
    validationError: null,
  });
  const fetcher = vi.fn(async (_url, init?: RequestInit) =>
    init?.method === "PUT"
      ? Response.json(
          { code: "mcp_config_conflict", message: "conflict" },
          { status: 409 },
        )
      : Response.json({
          text: "{}",
          sha256: "b".repeat(64),
          validationError: null,
        }),
  );
  vi.stubGlobal("fetch", fetcher);
  render(<McpSettings />, { wrapper: harness.wrapper });
  const editor = screen.getByRole("textbox", {
    name: "MCP JSON configuration",
  });
  fireEvent.change(editor, { target: { value: "draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText(
    "MCP configuration changed outside this editor. Reload it before saving.",
  );
  expect((editor as HTMLTextAreaElement).value).toBe("draft");
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  expect(
    screen.getByText(
      "MCP configuration changed outside this editor. Reload it before saving.",
    ),
  ).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Reload configuration" }));
  await waitFor(() => expect((editor as HTMLTextAreaElement).value).toBe("{}"));
});

it("disables editing and prevents duplicate submissions while saving", async () => {
  const harness = createQueryClientTestHarness({
    queries: { staleTime: Infinity, retry: false },
  });
  harness.queryClient.setQueryData(mcpConfigQueryKey(), {
    text: starter,
    sha256: null,
    validationError: null,
  });
  let finish: (response: Response) => void = () => {};
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const fetcher = vi.fn(() => pending);
  vi.stubGlobal("fetch", fetcher);
  render(<McpSettings />, { wrapper: harness.wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByRole("button", { name: "Saving…" });
  expect(
    (
      screen.getByRole("textbox", {
        name: "MCP JSON configuration",
      }) as HTMLTextAreaElement
    ).disabled,
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Saving…" }));
  expect(fetcher).toHaveBeenCalledTimes(1);
  finish(
    Response.json({ text: starter, sha256: revision, validationError: null }),
  );
  await screen.findByText("Saved");
});

it("retries an initial load failure", async () => {
  const harness = createQueryClientTestHarness({ queries: { retry: false } });
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ message: "failure" }, { status: 500 }),
    )
    .mockResolvedValueOnce(
      Response.json({ text: starter, sha256: null, validationError: null }),
    );
  vi.stubGlobal("fetch", fetcher);
  render(<McpSettings />, { wrapper: harness.wrapper });
  await screen.findByText("Could not load MCP configuration.");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByRole("textbox", { name: "MCP JSON configuration" });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("retains the draft when saving fails", async () => {
  const harness = createQueryClientTestHarness({
    queries: { staleTime: Infinity, retry: false },
  });
  harness.queryClient.setQueryData(mcpConfigQueryKey(), {
    text: starter,
    sha256: revision,
    validationError: null,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ message: "failure" }, { status: 500 })),
  );
  render(<McpSettings />, { wrapper: harness.wrapper });
  const editor = screen.getByRole("textbox", {
    name: "MCP JSON configuration",
  });
  fireEvent.change(editor, { target: { value: "draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Could not save MCP configuration.");
  expect((editor as HTMLTextAreaElement).value).toBe("draft");
});

it("does not replace a saved draft with an earlier read", async () => {
  const harness = createQueryClientTestHarness({
    queries: { staleTime: Infinity, retry: false },
  });
  const original = { text: starter, sha256: revision, validationError: null };
  const changed = {
    text: '{"mcpServers":{"new":{"command":"echo"}}}',
    sha256: "b".repeat(64),
    validationError: null,
  };
  harness.queryClient.setQueryData(mcpConfigQueryKey(), original);
  let finishRead: (response: Response) => void = () => {};
  const pendingRead = new Promise<Response>((resolve) => {
    finishRead = resolve;
  });
  const fetcher = vi.fn(
    async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "PUT" ? Response.json(changed) : pendingRead,
  );
  vi.stubGlobal("fetch", fetcher);
  render(<McpSettings />, { wrapper: harness.wrapper });
  const editor = screen.getByRole("textbox", {
    name: "MCP JSON configuration",
  }) as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: changed.text } });
  const read = harness.queryClient.refetchQueries({
    queryKey: mcpConfigQueryKey(),
  });
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved");
  await act(async () => {
    finishRead(Response.json(original));
    await read;
  });
  expect(harness.queryClient.getQueryData(mcpConfigQueryKey())).toEqual(
    changed,
  );
  await waitFor(() => expect(editor.value).toBe(changed.text));
});
