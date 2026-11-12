import type { QueryClient } from "@tanstack/react-query";
import type {
  ColdStorageSettingsUpdate,
  ColdStorageStatusResponse,
} from "@bb/server-contract";
import { coldStorageStatusQueryKey } from "../queries/query-keys";

interface ColdStorageWrite {
  previous: ColdStorageStatusResponse | undefined;
}

export async function beginColdStorageSettingsWrite({
  queryClient,
  update,
}: {
  queryClient: QueryClient;
  update: ColdStorageSettingsUpdate;
}): Promise<ColdStorageWrite> {
  const queryKey = coldStorageStatusQueryKey();
  await queryClient.cancelQueries({ queryKey });
  const previous =
    queryClient.getQueryData<ColdStorageStatusResponse>(queryKey);
  if (previous !== undefined) {
    queryClient.setQueryData<ColdStorageStatusResponse>(queryKey, {
      ...previous,
      ...update,
    });
  }
  return { previous };
}

export function rollbackColdStorageSettingsWrite({
  queryClient,
  write,
}: {
  queryClient: QueryClient;
  write: ColdStorageWrite | undefined;
}): void {
  if (write?.previous === undefined) return;
  queryClient.setQueryData<ColdStorageStatusResponse>(
    coldStorageStatusQueryKey(),
    write.previous,
  );
}

export function invalidateColdStorageStatus({
  queryClient,
}: {
  queryClient: QueryClient;
}): void {
  void queryClient.invalidateQueries({ queryKey: coldStorageStatusQueryKey() });
}
