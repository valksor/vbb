// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpPromptDrawer } from "./McpPromptDrawer";

const mocks = vi.hoisted(() => ({ resolve: vi.fn() }));

vi.mock("@/lib/sdk", () => ({
  sdk: {
    threads: { experimental_mcp: { prompts: { resolve: mocks.resolve } } },
  },
}));

describe("McpPromptDrawer", () => {
  afterEach(() => { cleanup(); mocks.resolve.mockReset(); });
  it("preserves prompt argument whitespace and previews before explicit use", async () => {
    mocks.resolve.mockResolvedValue({
      version: 1,
      kind: "prompt",
      origin: {
        serverName: "files",
        hostId: "host",
        configSnapshotId: "config",
      },
      name: "greet",
      arguments: { subject: "  Ada = Lovelace  " },
      result: {
        messages: [{ role: "user", content: { type: "text", text: "hello" } }],
      },
    });
    const onUse = vi.fn(async () => undefined);
    render(
      <McpPromptDrawer
        threadId="thread"
        sessionId="session"
        onClose={() => {}}
        onUse={onUse}
        prompt={{
          commandName: "/mcp/files/greet",
          description: null,
          title: "Greet",
          name: "greet",
          serverName: "files",
          arguments: [{ name: "subject", description: null, required: true }],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Preview prompt" }));
    expect(
      await screen.findByText("Enter a value for subject."),
    ).not.toBeNull();
    fireEvent.change(screen.getByLabelText(/subject/), {
      target: { value: "  Ada = Lovelace  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview prompt" }));
    await waitFor(() =>
      expect(mocks.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          arguments: { subject: "  Ada = Lovelace  " },
        }),
      ),
    );
    expect(onUse).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Use prompt" }));
    await waitFor(() => expect(onUse).toHaveBeenCalledTimes(1));
  });

  it("clears a preview when the same prompt receives a replacement session", async () => {
    mocks.resolve.mockResolvedValue({
      version: 1,
      kind: "prompt",
      origin: {
        serverName: "files",
        hostId: "host",
        configSnapshotId: "config",
      },
      name: "greet",
      arguments: {},
      result: {
        messages: [
          { role: "assistant", content: { type: "text", text: "old preview" } },
        ],
      },
    });
    const prompt = {
      commandName: "mcp/files/greet",
      description: null,
      title: "Greet",
      name: "greet",
      serverName: "files",
      arguments: [],
    };
    const view = render(
      <McpPromptDrawer
        threadId="thread"
        sessionId="one"
        onClose={() => {}}
        onUse={vi.fn(async () => undefined)}
        prompt={prompt}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Preview prompt" }));
    await screen.findByText("old preview");
    view.rerender(
      <McpPromptDrawer
        threadId="thread"
        sessionId="two"
        onClose={() => {}}
        onUse={vi.fn(async () => undefined)}
        prompt={prompt}
      />,
    );
    expect(screen.queryByText("old preview")).toBeNull();
    view.rerender(
      <McpPromptDrawer
        threadId="replacement-thread"
        sessionId="two"
        onClose={() => {}}
        onUse={vi.fn(async () => undefined)}
        prompt={prompt}
      />,
    );
    expect(screen.queryByText("old preview")).toBeNull();
  });

  it("retries resolution and use, preserving ordered roles and bounded binary previews", async () => {
    mocks.resolve
      .mockRejectedValueOnce(new Error("Resolve failed"))
      .mockResolvedValueOnce({
        version: 1,
        kind: "prompt",
        origin: {
          serverName: "files",
          hostId: "host",
          configSnapshotId: "config",
        },
        name: "greet",
        arguments: {},
        result: {
          messages: [
            {
              role: "assistant",
              content: { type: "text", text: "assistant first" },
            },
            {
              role: "user",
              content: {
                type: "image",
                data: "large-base64",
                mimeType: "image/png",
              },
            },
          ],
        },
      });
    const use = vi
      .fn()
      .mockRejectedValueOnce(new Error("Use failed"))
      .mockResolvedValueOnce(undefined);
    render(
      <McpPromptDrawer
        threadId="thread"
        sessionId="session"
        onClose={() => {}}
        onUse={use}
        prompt={{
          commandName: "mcp/files/greet",
          description: null,
          title: "Greet",
          name: "greet",
          serverName: "files",
          arguments: [],
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Preview prompt" }));
    await screen.findByText("Resolve failed");
    fireEvent.click(screen.getByRole("button", { name: "Preview prompt" }));
    await screen.findByText("assistant first");
    expect(
      screen.getAllByText(/Assistant|User/).map((node) => node.textContent),
    ).toEqual(["Assistant", "User"]);
    expect(screen.queryByText("large-base64")).toBeNull();
    expect(use).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Use prompt" }));
    await screen.findByText("Use failed");
    fireEvent.click(screen.getByRole("button", { name: "Use prompt" }));
    await waitFor(() => expect(use).toHaveBeenCalledTimes(2));
  });
});
