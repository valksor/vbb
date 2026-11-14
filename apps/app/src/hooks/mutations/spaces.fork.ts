import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { CreateSpaceRequest, UpdateSpaceRequest } from "@bb/server-contract";
import { sdk } from "@/lib/sdk";
import { invalidateSpaces } from "../cache-owners/spaces-cache-owner.fork";

export function useCreateSpace() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { showErrorToast: false },
    mutationFn: (request: CreateSpaceRequest) =>
      sdk.experimental_spaces.create(request),
    onSuccess: () => invalidateSpaces(queryClient),
  });
}

export function useUpdateSpace() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { showErrorToast: false },
    mutationFn: (request: UpdateSpaceRequest) =>
      sdk.experimental_spaces.update(request),
    onSuccess: () => invalidateSpaces(queryClient),
  });
}
