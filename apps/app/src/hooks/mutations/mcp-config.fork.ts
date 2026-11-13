import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { McpConfigUpdate } from "@bb/server-contract";
import { sdk } from "@/lib/sdk";
import { writeMcpConfigCache } from "../cache-owners/mcp-config-cache-owner.fork";

export function useUpdateMcpConfig() {
  const client = useQueryClient();
  return useMutation({
    meta: { showErrorToast: false },
    mutationFn: (input: McpConfigUpdate) => sdk.system.updateMcpConfig(input),
    onSuccess: (result) => writeMcpConfigCache(client, result),
  });
}
