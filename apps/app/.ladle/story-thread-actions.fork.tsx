import type { ReactNode } from "react";
import { useLayoutEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { SidebarBootstrapResponse } from "@bb/server-contract";
import { sidebarNavigationQueryKey } from "@/hooks/queries/query-keys";
import { ThreadActionsProvider } from "@/components/thread/ThreadActionsProvider";

export function StoryThreadActionsProvider({
  children,
  navigation,
}: {
  children: ReactNode;
  navigation?: SidebarBootstrapResponse;
}) {
  const client = useQueryClient();
  useLayoutEffect(() => {
    if (navigation !== undefined) {
      client.setQueryData(sidebarNavigationQueryKey(), navigation);
    }
  }, [client, navigation]);
  return <ThreadActionsProvider>{children}</ThreadActionsProvider>;
}
