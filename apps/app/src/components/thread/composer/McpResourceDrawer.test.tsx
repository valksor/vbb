// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpResourceDrawer } from "./McpResourceDrawer";

const mocks = vi.hoisted(() => ({ read: vi.fn() }));

vi.mock("@/lib/sdk", () => ({
  sdk: {
    threads: {
      experimental_mcp: {
        resources: {
          list: vi.fn(async () => ({
            sessionId: "session",
            resources: [],
            resourceTemplates: [
              {
                name: "log",
                serverName: "files",
                title: "Log",
                description: null,
                mimeType: "text/plain",
                uriTemplate: "file:///{name}",
                variables: ["name"],
              },
            ],
          })),
          read: mocks.read,
        },
      },
    },
  },
}));

describe("McpResourceDrawer", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });
  it("ignores a late read after the drawer closes", async () => {
    let resolveRead: (value: any) => void;
    mocks.read.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    const onOpenChange = vi.fn();
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <McpResourceDrawer
          threadId="thread"
          open
          onOpenChange={onOpenChange}
          onAttach={vi.fn(async () => undefined)}
        />
      </QueryClientProvider>,
    );
    fireEvent.change(await screen.findByLabelText("name"), {
      target: { value: "late" },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Read resource" }),
    );
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <McpResourceDrawer
          threadId="thread"
          open={false}
          onOpenChange={onOpenChange}
          onAttach={vi.fn(async () => undefined)}
        />
      </QueryClientProvider>,
    );
    resolveRead!({
      version: 1,
      kind: "resource",
      origin: {
        serverName: "files",
        hostId: "host",
        configSnapshotId: "config",
      },
      requestedUri: "file:///late",
      result: {
        contents: [
          { uri: "file:///late", mimeType: "text/plain", text: "late" },
        ],
      },
    });
    await waitFor(() => expect(screen.queryByText("late")).toBeNull());
  });

  it("reads a selected template before explicitly attaching its snapshot", async () => {
    mocks.read.mockResolvedValue({
      version: 1,
      kind: "resource",
      origin: {
        serverName: "files",
        hostId: "host",
        configSnapshotId: "config",
      },
      requestedUri: "file:///a",
      result: {
        contents: [{ mimeType: "text/plain", text: "hello", uri: "file:///a" }],
      },
    });
    const onAttach = vi.fn(async () => undefined);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <McpResourceDrawer
          threadId="thread"
          open
          onOpenChange={() => {}}
          onAttach={onAttach}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(await screen.findByLabelText("name"), {
      target: { value: "a b" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Read resource" }));
    await waitFor(() =>
      expect(mocks.read).toHaveBeenCalledWith(
        expect.objectContaining({
          uriTemplate: "file:///{name}",
          variables: expect.objectContaining({ name: "a b" }),
        }),
      ),
    );
    expect(onAttach).not.toHaveBeenCalled();
    fireEvent.click(
      await screen.findByRole("button", { name: "Attach resource" }),
    );
    await waitFor(() => expect(onAttach).toHaveBeenCalledTimes(1));
  });

  it("recovers from read and attach failures without attaching implicitly", async () => {
    mocks.read
      .mockRejectedValueOnce(new Error("Read failed"))
      .mockResolvedValueOnce({
        version: 1,
        kind: "resource",
        origin: {
          serverName: "files",
          hostId: "host",
          configSnapshotId: "config",
        },
        requestedUri: "file:///a",
        result: {
          contents: [
            {
              uri: "file:///a",
              mimeType: "application/octet-stream",
              blob: "very-long-base64",
            },
          ],
        },
      });
    const attach = vi
      .fn()
      .mockRejectedValueOnce(new Error("Attach failed"))
      .mockResolvedValueOnce(undefined);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <McpResourceDrawer
          threadId="thread"
          open
          onOpenChange={() => {}}
          onAttach={attach}
        />
      </QueryClientProvider>,
    );
    fireEvent.change(await screen.findByLabelText("name"), {
      target: { value: "a" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Read resource" }));
    await screen.findByText("Read failed");
    fireEvent.click(screen.getByRole("button", { name: "Read resource" }));
    await screen.findByText("Binary content");
    expect(screen.queryByText("very-long-base64")).toBeNull();
    expect(attach).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Attach resource" }));
    await screen.findByText("Attach failed");
    fireEvent.click(screen.getByRole("button", { name: "Attach resource" }));
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(2));
  });
});
