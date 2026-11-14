import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Button } from "@bb/shared-ui/button";
import {
  SettingsSection,
  SettingsWithControl,
} from "@/components/ui/settings-section";
import type { LocalHostDaemonAccessState } from "@/lib/local-host-daemon-access";
import { getPluginConfigurationRoutePath } from "@/lib/route-paths";
import {
  CLAUDE_CODE_PLUGIN_ID,
  useClaudeCodePluginEnabled,
} from "./claude-code-plugin.fork";
import { ColdStorageSettings } from "./ColdStorageSettings.fork";
import { McpSettings } from "./McpSettings.fork";
import { QuickRepliesSetting } from "./QuickRepliesSetting";
import { getSettingsSectionRoutePath } from "./settings-sections";
import { SpacesSettings } from "./SpacesSettings.fork";

interface ValksorSettingsSectionProps {
  accessState: LocalHostDaemonAccessState;
  hasDaemon: boolean;
  terminalControl: ReactNode;
}

const LINK_CLASS =
  "rounded-sm underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function TerminalGroup({
  accessState,
  hasDaemon,
  terminalControl,
}: ValksorSettingsSectionProps) {
  if (accessState === "unavailable") return null;
  return (
    <SettingsSection title="Terminal">
      {hasDaemon ? (
        terminalControl
      ) : (
        <SettingsWithControl
          label="Terminal default"
          description={
            <>
              Local editor integration is not connected. See{" "}
              <Link
                to={getSettingsSectionRoutePath("files")}
                className={LINK_CLASS}
              >
                Settings → Files
              </Link>
              .
            </>
          }
        >
          {null}
        </SettingsWithControl>
      )}
    </SettingsSection>
  );
}

function ClaudeCodeGroup() {
  const enabled = useClaudeCodePluginEnabled();
  if (!enabled) return null;
  return (
    <SettingsSection title="Claude Code">
      <SettingsWithControl
        label="Claude Code profiles"
        description="Profiles are edited on the Claude Code plugin page."
      >
        <Button asChild variant="outline" size="sm">
          <Link
            to={getPluginConfigurationRoutePath({
              pluginId: CLAUDE_CODE_PLUGIN_ID,
            })}
          >
            Open
          </Link>
        </Button>
      </SettingsWithControl>
    </SettingsSection>
  );
}

export function ValksorSettingsSection(props: ValksorSettingsSectionProps) {
  return (
    <>
      <SettingsSection title="Composer">
        <QuickRepliesSetting />
      </SettingsSection>
      <SpacesSettings />
      <McpSettings />
      <TerminalGroup {...props} />
      <ColdStorageSettings />
      <ClaudeCodeGroup />
    </>
  );
}
