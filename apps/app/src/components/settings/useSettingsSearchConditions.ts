import { useMemo, useState } from "react";
import {
  useCliCommandStatus,
  useSystemConfig,
} from "@/hooks/queries/system-queries";
import { useLocalHostDaemonAccess } from "@/hooks/useHostDaemon";
import { isDesktopBrowserAvailable } from "@/lib/bb-desktop";
import { localhostLinkRewriteDescription } from "@/lib/localhost-link-rewrite-description";
import { useClaudeCodePluginEnabled } from "./claude-code-plugin.fork";
import { hasKeyedChoices, usePluginChoices } from "./PluginChoiceSettings";
import type { SettingsSearchCondition } from "./settings-search";

export function useSettingsSearchConditions(): ReadonlySet<SettingsSearchCondition> {
  const pluginChoices = usePluginChoices();
  const choiceLabels = new Set(
    pluginChoices.slots.map((choice) => choice.label),
  );
  const { accessState } = useLocalHostDaemonAccess();
  const cliCommandSupported = useCliCommandStatus().data?.supported ?? false;
  const systemConfig = useSystemConfig().data;
  const performanceDiagnosticsAvailable =
    systemConfig?.performanceDiagnosticsAvailable ?? false;
  const pluginUpdatesEnabled = systemConfig?.experiments.pluginUpdates ?? false;
  const telemetryAvailable =
    systemConfig !== undefined && (systemConfig.telemetryAvailable ?? true);
  const [desktopBrowserAvailable] = useState(isDesktopBrowserAvailable);
  const [rewritesLocalhostLinks] = useState(
    () =>
      localhostLinkRewriteDescription(
        typeof window === "undefined" ? undefined : window.location.hostname,
      ) !== null,
  );
  const hasFileOpeners = hasKeyedChoices(pluginChoices.fileOpeners);
  const hasMarkdownRendererChoices =
    hasKeyedChoices(pluginChoices.codeFences) ||
    hasKeyedChoices(pluginChoices.directives);
  const hasComposers = choiceLabels.has("Composer");
  const hasDiffRenderers = choiceLabels.has("Diffs");
  const hasSourceCodeRenderers = choiceLabels.has("Source code");
  const hasThreadLists = choiceLabels.has("Sidebar thread list");
  const hasSidebarNavigations = choiceLabels.has("Navigation");
  const hasThreadHeaderTitles = choiceLabels.has("Thread header title");
  const hasFilePreferences = accessState !== "unavailable";
  const hasClaudeCodeProfiles = useClaudeCodePluginEnabled();

  return useMemo(() => {
    const conditions: [SettingsSearchCondition, boolean][] = [
      ["claudeCodeProfiles", hasClaudeCodeProfiles],
      ["markdownRendererChoices", hasMarkdownRendererChoices],
      ["cliCommand", cliCommandSupported],
      ["composers", hasComposers],
      ["desktopBrowser", desktopBrowserAvailable],
      ["diffRenderers", hasDiffRenderers],
      ["fileOpeners", hasFileOpeners],
      ["filePreferences", hasFilePreferences],
      ["localhostLinkRewrite", rewritesLocalhostLinks],
      ["performanceDiagnostics", performanceDiagnosticsAvailable],
      ["pluginUpdates", pluginUpdatesEnabled],
      ["sidebarNavigations", hasSidebarNavigations],
      ["sourceCodeRenderers", hasSourceCodeRenderers],
      ["telemetry", telemetryAvailable],
      ["threadHeaderTitles", hasThreadHeaderTitles],
      ["threadLists", hasThreadLists],
    ];
    return new Set(
      conditions.flatMap(([condition, met]) => (met ? [condition] : [])),
    );
  }, [
    hasClaudeCodeProfiles,
    cliCommandSupported,
    hasMarkdownRendererChoices,
    hasFileOpeners,
    desktopBrowserAvailable,
    hasComposers,
    hasDiffRenderers,
    hasFilePreferences,
    hasSidebarNavigations,
    hasSourceCodeRenderers,
    hasThreadHeaderTitles,
    hasThreadLists,
    performanceDiagnosticsAvailable,
    pluginUpdatesEnabled,
    rewritesLocalhostLinks,
    telemetryAvailable,
  ]);
}
