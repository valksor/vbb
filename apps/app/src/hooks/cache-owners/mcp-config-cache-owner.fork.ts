import type { QueryClient } from "@tanstack/react-query";
import type { McpConfigResponse } from "@bb/server-contract";
import { mcpConfigQueryKey } from "../queries/query-keys";

export async function writeMcpConfigCache(
  queryClient: QueryClient,
  config: McpConfigResponse,
) {
  await queryClient.cancelQueries({ queryKey: mcpConfigQueryKey() });
  queryClient.setQueryData(mcpConfigQueryKey(), config);
}
