import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { sdk } from "@/lib/sdk";
import {
  applyResolvedThreadPendingInteraction,
  invalidateThreadPendingInteractionResolutionQueries,
} from "../cache-owners/mutation-cache-effects";

export function useTerminalHandoffMutations(threadId: string) {
  const queryClient = useQueryClient();
  const refresh = () =>
    invalidateThreadPendingInteractionResolutionQueries({
      queryClient,
      threadId,
    });
  const create = useMutation({
    meta: { showErrorToast: false },
    mutationFn: sdk.terminalHandoffs.create,
    onSettled: refresh,
  });
  const launch = useMutation({
    meta: { showErrorToast: false },
    mutationFn: sdk.terminalHandoffs.launch,
    onSettled: refresh,
  });
  const resolve = useMutation({
    meta: { showErrorToast: false },
    mutationFn: sdk.terminalHandoffs.resolve,
    onSuccess: (interaction) =>
      applyResolvedThreadPendingInteraction({ interaction, queryClient }),
    onSettled: refresh,
  });
  return { create, launch, resolve };
}

export function useTerminalHandoffTargets(handoffId: string) {
  return useQuery({
    queryKey: ["terminal-handoff-targets", handoffId],
    queryFn: ({ signal }) =>
      sdk.terminalHandoffs.targets({ handoffId, signal }),
  });
}
