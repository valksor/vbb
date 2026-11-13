import { queryOptions, useQuery } from "@tanstack/react-query";
import { sdk } from "@/lib/sdk";
import { mcpConfigQueryKey } from "./query-keys";

export function mcpConfigQueryOptions() {
  return queryOptions({
    queryKey: mcpConfigQueryKey(),
    queryFn: ({ signal }) => sdk.system.getMcpConfig({ signal }),
    meta: { showErrorToast: false },
  });
}

export function useMcpConfig() {
  return useQuery(mcpConfigQueryOptions());
}
