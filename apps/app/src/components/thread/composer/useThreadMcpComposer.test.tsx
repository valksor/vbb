// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useThreadMcpComposer } from "./useThreadMcpComposer";

const mutateAsync = vi.fn();

vi.mock("@/hooks/mutations/project-mutations", () => ({
  useUploadPromptAttachment: () => ({ mutateAsync }),
}));

describe("useThreadMcpComposer", () => {
  it("uses the current writer when the same composer target changes during upload", async () => {
    mutateAsync.mockResolvedValueOnce({
      mimeType: "application/vnd.bb.mcp-context+json",
      name: "mcp-context.json",
      path: "upload",
      sizeBytes: 1,
    });
    const first = vi.fn();
    const second = vi.fn();
    const { result, rerender } = renderHook(
      ({ target }) => useThreadMcpComposer({ projectId: "project", target }),
      { initialProps: { target: { key: "composer", addAttachment: first } } },
    );
    rerender({ target: { key: "composer", addAttachment: second } });
    await result.current.attachContext({
      version: 1,
      kind: "resource",
      origin: {
        serverName: "files",
        hostId: "host",
        configSnapshotId: "config",
      },
      requestedUri: "file:///a",
      result: {
        contents: [{ uri: "file:///a", mimeType: "text/plain", text: "text" }],
      },
    });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(
      expect.objectContaining({ experimental_mcpContext: true }),
    );
  });

  it("appends an explicitly marked attachment to an unchanged composer", async () => {
    mutateAsync.mockResolvedValueOnce({
      mimeType: "application/vnd.bb.mcp-context+json",
      name: "mcp-context.json",
      path: "upload",
      sizeBytes: 1,
    });
    const addAttachment = vi.fn();
    const { result } = renderHook(() =>
      useThreadMcpComposer({
        projectId: "project",
        target: { key: "composer", addAttachment },
      }),
    );
    await result.current.attachContext({
      version: 1,
      kind: "resource",
      origin: {
        serverName: "files",
        hostId: "host",
        configSnapshotId: "config",
      },
      requestedUri: "file:///a",
      result: {
        contents: [{ uri: "file:///a", mimeType: "text/plain", text: "text" }],
      },
    });
    expect(addAttachment).toHaveBeenCalledWith(
      expect.objectContaining({
        experimental_mcpContext: true,
        path: "upload",
      }),
    );
  });

  it("refuses a completed upload after its composer target ends", async () => {
    let finishUpload: (value: {
      mimeType: string;
      name: string;
      path: string;
      sizeBytes: number;
    }) => void;
    mutateAsync.mockReturnValue(
      new Promise((resolve) => {
        finishUpload = resolve;
      }),
    );
    const addAttachment = vi.fn();
    type Target = { key: string; addAttachment: typeof addAttachment } | null;
    const target: Target = {
      key: "composer",
      addAttachment,
    };
    const { result, rerender } = renderHook<
      ReturnType<typeof useThreadMcpComposer>,
      { target: Target }
    >(({ target }) => useThreadMcpComposer({ projectId: "project", target }), {
      initialProps: { target },
    });
    const attaching = result.current.attachContext({
      version: 1,
      kind: "resource",
      origin: {
        serverName: "files",
        hostId: "host",
        configSnapshotId: "config",
      },
      requestedUri: "file:///a",
      result: {
        contents: [{ uri: "file:///a", mimeType: "text/plain", text: "text" }],
      },
    });
    rerender({ target: null });
    finishUpload!({
      mimeType: "application/vnd.bb.mcp-context+json",
      name: "mcp-context.json",
      path: "upload",
      sizeBytes: 1,
    });
    await expect(attaching).rejects.toThrow("The composer changed");
    expect(addAttachment).not.toHaveBeenCalled();
  });
});
