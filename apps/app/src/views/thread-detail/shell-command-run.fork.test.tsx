// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BbHttpError } from "@bb/sdk/browser";
import { appToast } from "@/components/ui/app-toast";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { useShellCommandRun } from "./shell-command-run.fork";

const mocks = vi.hoisted(() => ({ create: vi.fn(), launch: vi.fn() }));
vi.mock("@/lib/sdk", () => ({
  sdk: {
    terminalHandoffs: {
      create: mocks.create,
      launch: mocks.launch,
      resolve: vi.fn(),
    },
  },
}));
function Fixture({
  preferredTarget = null,
}: {
  preferredTarget?: { id: string; label: string } | null;
}) {
  const { drawer, shellCommandRunner } = useShellCommandRun({
    threadId: "thr_test",
    machineLabel: "Machine",
    preferredTarget,
    workspacePreviewRootPath: "/tmp",
  });
  return (
    <>
      {drawer}
      <button
        onClick={() => shellCommandRunner?.("printf '%s' \"$HOME\"", null)}
      >
        Open
      </button>
    </>
  );
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});
describe("shell command handoff", () => {
  it("requires shell choice and reuses a created request after launch failure", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    mocks.create.mockResolvedValue({
      id: "pint_test",
      payload: { command: "printf '%s' \"$HOME\"", language: "bash" },
    });
    mocks.launch
      .mockRejectedValueOnce(
        new BbHttpError({
          status: 502,
          code: "terminal_handoff_launch_failed",
          message: "Could not open the terminal.",
          body: { message: "Could not open the terminal." },
        }),
      )
      .mockResolvedValueOnce({});
    const { wrapper } = createQueryClientTestHarness();
    const toast = vi.spyOn(appToast, "error");
    render(<Fixture />, { wrapper });
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(mocks.create).not.toHaveBeenCalled();
    const select = await screen.findByLabelText("Shell");
    fireEvent.change(select, { target: { value: "bash" } });
    fireEvent.click(screen.getByRole("button", { name: "Run in terminal" }));
    await screen.findByText("Could not open the terminal.");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByText(/HTTP 502/)).toBeNull();
    expect(toast).not.toHaveBeenCalled();
    expect(mocks.create.mock.calls[0]![0]).toEqual({
      threadId: "thr_test",
      command: "printf '%s' \"$HOME\"",
      language: "bash",
      cwd: "/tmp",
      reason: "Run this command from the conversation.",
    });
    expect(mocks.launch.mock.calls[0]![0]).toEqual({ handoffId: "pint_test" });
    expect(screen.queryByLabelText("Shell")).toBeNull();
    expect(screen.getByText("Shell: bash")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Run in terminal" }));
    await waitFor(() => expect(mocks.launch).toHaveBeenCalledTimes(2));
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
  it("uses the preferred terminal label and forwards its ID", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    mocks.create.mockResolvedValue({
      id: "pint_target",
      payload: { command: "printf '%s' \"$HOME\"", language: "sh" },
    });
    mocks.launch.mockResolvedValue({});
    const { wrapper } = createQueryClientTestHarness();
    render(
      <Fixture preferredTarget={{ id: "target-id", label: "Ghostty" }} />,
      { wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    fireEvent.change(await screen.findByLabelText("Shell"), {
      target: { value: "sh" },
    });
    expect(screen.getByText("Ghostty")).toBeTruthy();
    expect(screen.queryByText("target-id")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run in terminal" }));
    await waitFor(() =>
      expect(mocks.launch.mock.calls[0]?.[0]).toEqual({
        handoffId: "pint_target",
        targetId: "target-id",
      }),
    );
  });
});
