// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpAuthorizationBanner } from "./McpAuthorizationBanner";

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  finish: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock("@/lib/sdk", () => ({
  sdk: {
    threads: {
      experimental_mcp: {
        auth: {
          start: mocks.start,
          finish: mocks.finish,
          disconnect: mocks.disconnect,
        },
      },
    },
  },
}));

describe("McpAuthorizationBanner", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });
  it("keeps cancellation retryable after a failure", async () => {
    mocks.finish
      .mockRejectedValueOnce(new Error("Cancel failed"))
      .mockResolvedValueOnce(undefined);
    render(
      <McpAuthorizationBanner
        threadId="thread"
        interaction={{
          id: "attempt",
          sessionId: "session",
          serverName: "files",
          expiresAt: 1,
          state: "pending",
        }}
        onRefresh={vi.fn(async () => undefined)}
        onPendingChange={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel sign-in" }));
    await screen.findByText("Cancel failed");
    fireEvent.click(screen.getByRole("button", { name: "Cancel sign-in" }));
    await waitFor(() => expect(mocks.finish).toHaveBeenCalledTimes(2));
  });

  it("recovers from a failed start and retains a link when the popup is blocked", async () => {
    mocks.start
      .mockRejectedValueOnce(new Error("Start failed"))
      .mockResolvedValueOnce({
        state: "pending",
        attemptId: "new",
        authorizationUrl: "https://example.com/auth",
      });
    const refresh = vi.fn(async () => undefined);
    render(
      <McpAuthorizationBanner
        threadId="thread"
        interaction={{
          id: "old",
          sessionId: "session",
          serverName: "files",
          expiresAt: 1,
          state: "required",
        }}
        onRefresh={refresh}
        onPendingChange={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText("Start failed");
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(
      (
        await screen.findByRole("link", { name: "Open sign-in page" })
      ).getAttribute("href"),
    ).toBe("https://example.com/auth");
  });

  it("starts, cancels, and disconnects only from explicit actions", async () => {
    mocks.start.mockResolvedValue({
      state: "pending",
      attemptId: "new-attempt",
      authorizationUrl: "https://example.com/auth",
    });
    const refresh = vi.fn(async () => undefined);
    const pending = vi.fn();
    render(
      <McpAuthorizationBanner
        threadId="thread"
        interaction={{
          id: "attempt",
          sessionId: "session",
          serverName: "files",
          expiresAt: 1,
          state: "required",
        }}
        onRefresh={refresh}
        onPendingChange={pending}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText("Complete sign-in in your browser.");
    expect(mocks.finish).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel sign-in" }));
    await waitFor(() =>
      expect(mocks.finish).toHaveBeenCalledWith({
        attemptId: "new-attempt",
        outcome: "cancelled",
        threadId: "thread",
      }),
    );
    render(
      <McpAuthorizationBanner
        threadId="thread"
        interaction={{
          id: "attempt",
          sessionId: "session",
          serverName: "files",
          expiresAt: 1,
          state: "authorized",
        }}
        onRefresh={refresh}
        onPendingChange={pending}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(mocks.disconnect).toHaveBeenCalledWith({
        serverName: "files",
        sessionId: "session",
        threadId: "thread",
      }),
    );
    expect(refresh).toHaveBeenCalled();
  });
});
