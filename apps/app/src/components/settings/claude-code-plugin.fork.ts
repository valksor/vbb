import { usePluginList } from "@/hooks/queries/plugin-settings-queries";

export const CLAUDE_CODE_PLUGIN_ID = "provider-claude-code";

export function useClaudeCodePluginEnabled(): boolean {
  const plugins = usePluginList({ enabled: true }).data?.plugins;
  return (
    plugins?.some(
      (plugin) => plugin.id === CLAUDE_CODE_PLUGIN_ID && plugin.enabled,
    ) ?? false
  );
}
