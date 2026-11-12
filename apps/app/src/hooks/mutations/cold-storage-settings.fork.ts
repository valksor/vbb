import {
  useIsMutating,
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import type { ColdStorageSettingsUpdate } from "@bb/server-contract";
import { appToast } from "@/components/ui/app-toast";
import { sdk } from "@/lib/sdk";
import {
  beginColdStorageSettingsWrite,
  invalidateColdStorageStatus,
  rollbackColdStorageSettingsWrite,
} from "../cache-owners/cold-storage-cache-owner.fork";
import { COLD_STORAGE_SETTINGS_MUTATION_KEY } from "../queries/cold-storage-status.fork";

function isLastPendingColdStorageWrite(queryClient: QueryClient): boolean {
  return (
    queryClient.isMutating({
      mutationKey: COLD_STORAGE_SETTINGS_MUTATION_KEY,
    }) === 1
  );
}

interface ColdStorageSettingsSave {
  label: string;
  update: ColdStorageSettingsUpdate;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useIsColdStorageSavePending(): boolean {
  return useIsMutating({ mutationKey: COLD_STORAGE_SETTINGS_MUTATION_KEY }) > 0;
}

export function useUpdateColdStorageSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: COLD_STORAGE_SETTINGS_MUTATION_KEY,
    scope: { id: COLD_STORAGE_SETTINGS_MUTATION_KEY.join(":") },
    meta: { showErrorToast: false },
    mutationFn: ({ update }: ColdStorageSettingsSave) =>
      sdk.experimental_coldStorage.updateSettings(update),
    onMutate: ({ update }) =>
      beginColdStorageSettingsWrite({ queryClient, update }),
    onError: (error, { label }, write) => {
      appToast.error("Couldn’t save setting", {
        description: `${label} · ${errorMessage(error)}`,
      });
      if (isLastPendingColdStorageWrite(queryClient)) {
        rollbackColdStorageSettingsWrite({ queryClient, write });
      }
    },
    onSettled: () => {
      if (isLastPendingColdStorageWrite(queryClient)) {
        invalidateColdStorageStatus({ queryClient });
      }
    },
  });
}
