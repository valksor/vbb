import type { QueryClient } from "@tanstack/react-query";
import { sidebarNavigationQueryKey } from "../queries/query-keys";

export function invalidateSpaces(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: sidebarNavigationQueryKey() });
}
