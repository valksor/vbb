// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalHandoffInteraction } from "@bb/domain";
import { BbHttpError } from "@bb/sdk/browser";
import { TerminalHandoffBanner } from "./TerminalHandoffBanner.fork";

const mocks = vi.hoisted(() => ({
  launch: vi.fn(),
  resolve: vi.fn(),
  targets: vi.fn(),
}));
vi.mock("@/hooks/queries/host-queries", () => ({
  useHosts: () => ({ data: [{ id: "host-1", name: "Machine" }] }),
}));
vi.mock("@/hooks/mutations/terminal-handoff-mutations.fork", () => ({
  useTerminalHandoffMutations: () => ({
    launch: { mutateAsync: mocks.launch, isPending: false },
    resolve: { mutateAsync: mocks.resolve, isPending: false },
  }),
  useTerminalHandoffTargets: () => mocks.targets(),
}));
const handoff: TerminalHandoffInteraction = {
  id: "pint_test",
  threadId: "thr_test",
  turnId: null,
  status: "pending",
  statusReason: null,
  createdAt: 1,
  resolvedAt: null,
  resolution: null,
  origin: { kind: "core", feature: "terminal_handoff" },
  payload: {
    kind: "terminal_command",
    command: "printf '%s' \"$HOME\"",
    language: "sh",
    cwd: "/tmp",
    reason: "input",
    environmentId: "env",
    hostId: "host-1",
    source: null,
    launch: { state: "unattempted" },
  },
};
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
function setup(interaction = handoff) {
  mocks.targets.mockReturnValue({
    data: {
      enabled: true,
      targets: [
        {
          id: "terminal",
          label: "Terminal",
          kind: "terminal",
          capabilities: { runCommand: true },
        },
      ],
    },
    isPending: false,
    error: null,
  });
  return render(
    <TerminalHandoffBanner
      interaction={interaction}
      threadId="thr_test"
      collapsedByDefault={false}
    />,
  );
}
describe("terminal handoff banner", () => {
  it("forwards one launch and waits for the user to report completion", async () => {
    let release!: () => void;
    mocks.launch.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    setup();
    expect(screen.getByText(handoff.payload.command)).toBeTruthy();
    expect(screen.getByText("Machine", { selector: "dd" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Terminal"), {
      target: { value: "terminal" },
    });
    const run = screen.getByRole("button", { name: "Run in terminal" });
    fireEvent.click(run);
    fireEvent.click(run);
    expect(mocks.launch).toHaveBeenCalledTimes(1);
    expect(mocks.launch).toHaveBeenCalledWith({
      handoffId: "pint_test",
      targetId: "terminal",
      again: false,
    });
    release();
    await waitFor(() =>
      expect(screen.getByTestId("terminal-handoff-banner")).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "I finished" }));
    expect(mocks.resolve).toHaveBeenCalledWith({
      handoffId: "pint_test",
      kind: "terminal_command_outcome",
      outcome: "completed",
    });
  });
  it("requires confirmation before repeating and reports failure details", async () => {
    mocks.launch.mockResolvedValue({});
    mocks.resolve.mockResolvedValue({});
    setup({
      ...handoff,
      payload: {
        ...handoff.payload,
        launch: {
          state: "acknowledged",
          attemptId: "a",
          targetId: "terminal",
          targetLabel: "Terminal",
        },
      },
    });
    expect(
      screen.getByText(
        "Sent to terminal. Command completion is not confirmed.",
      ),
    ).toBeTruthy();
    expect((screen.getByLabelText("Terminal") as HTMLSelectElement).value).toBe(
      "terminal",
    );
    fireEvent.click(screen.getByRole("button", { name: "Run again" }));
    expect(
      screen.getByText("This command may already have run. Run it again?"),
    ).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Run again" })[1]!);
    await waitFor(() =>
      expect(mocks.launch).toHaveBeenCalledWith({
        handoffId: "pint_test",
        again: true,
        targetId: "terminal",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "It failed" }));
    fireEvent.change(screen.getByLabelText("What happened?"), {
      target: { value: "user report" },
    });
    expect(screen.getAllByRole("button", { name: "It failed" })).toHaveLength(
      1,
    );
    fireEvent.click(screen.getByRole("button", { name: "It failed" }));
    await waitFor(() =>
      expect(mocks.resolve).toHaveBeenCalledWith({
        handoffId: "pint_test",
        kind: "terminal_command_outcome",
        outcome: "failed",
        details: "user report",
      }),
    );
  });
  it("reports cancellation and disables launch when capability is off", async () => {
    setup();
    mocks.targets.mockReturnValue({
      data: { enabled: false, targets: [] },
      isPending: false,
      error: null,
    });
    cleanup();
    render(
      <TerminalHandoffBanner
        interaction={handoff}
        threadId="thr_test"
        collapsedByDefault={false}
      />,
    );
    expect(
      screen.getByText(
        "Command launching is disabled on the execution machine. Enable it before running this command.",
      ),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Run in terminal" })
        .hasAttribute("disabled"),
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.resolve).toHaveBeenCalledWith({
      handoffId: "pint_test",
      kind: "terminal_command_outcome",
      outcome: "cancelled",
    });
  });
  it.each([
    [
      { data: { enabled: true, targets: [] }, isPending: false, error: null },
      "No supported terminal is available on the execution machine.",
    ],
    [
      {
        data: undefined,
        isPending: false,
        error: new BbHttpError({
          status: 502,
          code: "host_unavailable",
          message:
            "The execution machine is disconnected. Reconnect it before running this command.",
          body: null,
        }),
      },
      "The execution machine is disconnected. Reconnect it before running this command.",
    ],
  ])("shows target discovery failure without launching", (result, message) => {
    mocks.targets.mockReturnValue(result);
    render(
      <TerminalHandoffBanner
        interaction={handoff}
        threadId="thr_test"
        collapsedByDefault={false}
      />,
    );
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByText(/HTTP 502/)).toBeNull();
    expect(
      screen
        .getByRole("button", { name: "Run in terminal" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(mocks.launch).not.toHaveBeenCalled();
  });
  it("refreshes disabled discovery and enables launch after recovery", async () => {
    const refetch = vi.fn();
    mocks.targets.mockReturnValue({
      data: { enabled: false, targets: [] },
      isPending: false,
      isFetching: false,
      error: null,
      refetch,
    });
    const view = render(
      <TerminalHandoffBanner
        interaction={handoff}
        threadId="thr_test"
        collapsedByDefault={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh terminals" }));
    expect(refetch).toHaveBeenCalledTimes(1);
    mocks.targets.mockReturnValue({
      data: {
        enabled: true,
        targets: [
          {
            id: "terminal",
            label: "Terminal",
            kind: "terminal",
            capabilities: { runCommand: true },
          },
        ],
      },
      isPending: false,
      isFetching: false,
      error: null,
      refetch,
    });
    view.rerender(
      <TerminalHandoffBanner
        interaction={handoff}
        threadId="thr_test"
        collapsedByDefault={false}
      />,
    );
    expect(
      screen
        .getByRole("button", { name: "Run in terminal" })
        .hasAttribute("disabled"),
    ).toBe(false);
  });
  it("shows the server launch message without an HTTP prefix", async () => {
    mocks.launch.mockRejectedValue(
      new BbHttpError({
        status: 409,
        code: "run_command_disabled",
        message:
          "Command launching is disabled on the execution machine. Enable it before running this command.",
        body: null,
      }),
    );
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Run in terminal" }));
    await screen.findByText(
      "Command launching is disabled on the execution machine. Enable it before running this command.",
    );
    expect(screen.queryByText(/HTTP 409/)).toBeNull();
  });
});
