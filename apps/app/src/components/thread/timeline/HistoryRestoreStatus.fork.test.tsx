// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HistoryRestoreStatus } from "./HistoryRestoreStatus.fork";

afterEach(cleanup);

describe("HistoryRestoreStatus", () => {
  it("shows restore progress while a restore is running", () => {
    render(
      <HistoryRestoreStatus
        state={{ kind: "pending", processedRows: 12, stage: "restoring", totalRows: 40 }}
      />,
    );
    expect(screen.getByText("Restoring this thread's history…")).toBeTruthy();
    expect(screen.getByText("12 of 40 rows")).toBeTruthy();
    expect(
      screen.getByRole("progressbar", { name: "History restore progress" })
        .getAttribute("aria-valuenow"),
    ).toBe("30");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("shows an indeterminate state before the restore has counts", () => {
    render(
      <HistoryRestoreStatus
        state={{ kind: "pending", processedRows: null, stage: "not_loaded", totalRows: null }}
      />,
    );
    expect(screen.getByText("Preparing this thread's history…")).toBeTruthy();
    expect(
      screen.getByRole("progressbar").hasAttribute("aria-valuenow"),
    ).toBe(false);
  });

  it("tells the user another restore is running when the server is busy", () => {
    render(
      <HistoryRestoreStatus
        state={{ kind: "pending", processedRows: null, stage: "busy", totalRows: null }}
      />,
    );
    expect(
      screen.getByText("Waiting for another history to finish restoring…"),
    ).toBeTruthy();
  });

  it("shows the stored failure message with a Retry action that runs once at a time", async () => {
    let finish: () => void = () => {};
    const onRetry = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    render(
      <HistoryRestoreStatus
        onRetry={onRetry}
        state={{ kind: "failed", message: "History restoration failed because the disk is full.", permanent: false }}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "History restoration failed because the disk is full.",
    );
    const retry = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(retry.hasAttribute("disabled")).toBe(true);
    finish();
    await waitFor(() => expect(retry.hasAttribute("disabled")).toBe(false));
  });

  it("keeps the row count out of the live region", () => {
    render(
      <HistoryRestoreStatus
        state={{ kind: "pending", processedRows: 12, stage: "restoring", totalRows: 40 }}
      />,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Restoring this thread's history…");
    expect(status.contains(screen.getByText("12 of 40 rows"))).toBe(false);
  });

  it("shows an animated bar with no fixed fill when the totals are unknown", () => {
    render(
      <HistoryRestoreStatus
        state={{ kind: "pending", processedRows: null, stage: "restoring", totalRows: null }}
      />,
    );
    const bar = screen.getByRole("progressbar");
    expect(bar.querySelector(".animate-indeterminate-progress")).not.toBeNull();
    expect(bar.querySelector("[style]")).toBeNull();
  });

  it("shows an inline error when the retry is refused and allows another try", async () => {
    const onRetry = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("restore_busy"))
      .mockResolvedValueOnce(undefined);
    render(
      <HistoryRestoreStatus
        onRetry={onRetry}
        state={{ kind: "failed", message: "Disk full.", permanent: false }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "The retry could not be started.",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).not.toContain(
        "The retry could not be started.",
      ),
    );
  });

  it("hides Retry for a permanent failure and says the archive is kept", () => {
    render(
      <HistoryRestoreStatus
        onRetry={vi.fn()}
        state={{ kind: "failed", message: "The stored history file is missing.", permanent: true }}
      />,
    );
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain(
      "The archived history is kept, but it cannot be restored.",
    );
  });

  it("offers no Retry when the page gives no handler", () => {
    render(
      <HistoryRestoreStatus
        state={{ kind: "failed", message: "The stored history file is missing.", permanent: true }}
      />,
    );
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});
