import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { sdk } from "@/lib/sdk";
import { threadMcpHeadStateQueryKey } from "./query-keys";

export { threadMcpHeadStateQueryKey } from "./query-keys";

export function useThreadMcpHeadState(threadId: string, enabled: boolean) {
  const [authorizationPending, setAuthorizationPending] = useState(false);
  const [seenThreadId, setSeenThreadId] = useState(threadId);
  if (seenThreadId !== threadId) {
    setSeenThreadId(threadId);
    setAuthorizationPending(false);
  }
  const query = useQuery({
    queryKey: threadMcpHeadStateQueryKey(threadId),
    queryFn: ({ signal }) =>
      sdk.threads.experimental_headState({ signal, threadId }),
    enabled,
    refetchInterval: (query) =>
      authorizationPending ||
      query.state.data?.mcp?.authorizations.some(
        (authorization) => authorization.state === "pending",
      )
        ? 1_000
        : false,
  });
  return { ...query, authorizationPending, setAuthorizationPending };
}
