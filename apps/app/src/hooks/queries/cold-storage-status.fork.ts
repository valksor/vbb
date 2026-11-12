import { queryOptions, useIsMutating, useQuery } from "@tanstack/react-query";
import { sdk } from "@/lib/sdk";
import { coldStorageStatusQueryKey } from "./query-keys";

export const COLD_STORAGE_STATUS_POLL_MS = 15_000;
export const COLD_STORAGE_SETTINGS_MUTATION_KEY = [
  "coldStorage",
  "settings",
] as const;

export function coldStorageStatusQueryOptions() {
  return queryOptions({
    queryKey: coldStorageStatusQueryKey(),
    queryFn: ({ signal }) => sdk.experimental_coldStorage.status({ signal }),
  });
}

export function useColdStorageStatus() {
  const savePending =
    useIsMutating({ mutationKey: COLD_STORAGE_SETTINGS_MUTATION_KEY }) > 0;
  return useQuery({
    ...coldStorageStatusQueryOptions(),
    refetchInterval: savePending ? false : COLD_STORAGE_STATUS_POLL_MS,
  });
}
