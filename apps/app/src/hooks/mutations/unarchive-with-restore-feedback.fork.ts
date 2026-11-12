import { appToast } from "@/components/ui/app-toast";
import { isHistoryRestorePending } from "@/lib/history-restore.fork";
import { sdk } from "@/lib/sdk";

export const UNARCHIVE_RESTORING_MESSAGE =
  "Restoring this thread's history before it is unarchived…";
export const UNARCHIVE_STILL_RESTORING_MESSAGE =
  "The history is still being restored on the server. Try unarchiving again in a moment.";

export async function unarchiveWithRestoreFeedback(
  threadId: string,
): Promise<void> {
  const toastId = `unarchive-restore-${threadId}`;
  let shown = false;
  try {
    await sdk.threads.unarchive({
      experimental_onHistoryRestore: () => {
        if (shown) return;
        shown = true;
        appToast.loading(UNARCHIVE_RESTORING_MESSAGE, { id: toastId });
      },
      threadId,
    });
  } catch (error) {
    if (isHistoryRestorePending(error)) {
      throw new Error(UNARCHIVE_STILL_RESTORING_MESSAGE);
    }
    throw error;
  } finally {
    if (shown) appToast.dismiss(toastId);
  }
}
