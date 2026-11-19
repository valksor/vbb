import { beforeEach, describe, expect, it, vi } from "vitest";
import { sdk } from "@/lib/sdk";
import { appToast } from "@/components/ui/app-toast";
import {
  UNARCHIVE_RESTORING_MESSAGE,
  UNARCHIVE_STILL_RESTORING_MESSAGE,
  unarchiveWithRestoreFeedback,
} from "./unarchive-with-restore-feedback.fork";

vi.mock("@/lib/sdk", () => ({ sdk: { threads: { unarchive: vi.fn() } } }));
vi.mock("@/components/ui/app-toast", () => ({
  appToast: { dismiss: vi.fn(), loading: vi.fn() },
}));

function restoreError(code: string) {
  return Object.assign(new Error("HTTP 503"), {
    body: { code, details: {}, message: "Restoring" },
    status: 503,
  });
}

describe("unarchiveWithRestoreFeedback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows one restoring toast while the sdk waits and removes it afterwards", async () => {
    vi.mocked(sdk.threads.unarchive).mockImplementation(async (args) => {
      args.experimental_onHistoryRestore?.({
        processedRows: 1,
        stage: "restoring",
        totalRows: 4,
      });
      args.experimental_onHistoryRestore?.({
        processedRows: 2,
        stage: "restoring",
        totalRows: 4,
      });
      return { ok: true, progress: "complete" };
    });
    await unarchiveWithRestoreFeedback("thr_cold");
    expect(appToast.loading).toHaveBeenCalledTimes(1);
    expect(appToast.loading).toHaveBeenCalledWith(UNARCHIVE_RESTORING_MESSAGE, {
      id: "unarchive-restore-thr_cold",
    });
    expect(appToast.dismiss).toHaveBeenCalledWith("unarchive-restore-thr_cold");
  });

  it("shows no toast for a thread that needs no restore", async () => {
    vi.mocked(sdk.threads.unarchive).mockResolvedValue({ ok: true, progress: "complete" });
    await unarchiveWithRestoreFeedback("thr_hot");
    expect(appToast.loading).not.toHaveBeenCalled();
    expect(appToast.dismiss).not.toHaveBeenCalled();
  });

  it("says the restore continues on the server when the wait runs out", async () => {
    vi.mocked(sdk.threads.unarchive).mockRejectedValue(
      restoreError("restore_in_progress"),
    );
    await expect(unarchiveWithRestoreFeedback("thr_cold")).rejects.toThrow(
      UNARCHIVE_STILL_RESTORING_MESSAGE,
    );
  });

  it("passes a failed restore through unchanged", async () => {
    const failed = restoreError("history_unavailable");
    vi.mocked(sdk.threads.unarchive).mockRejectedValue(failed);
    await expect(unarchiveWithRestoreFeedback("thr_cold")).rejects.toBe(failed);
  });
});
