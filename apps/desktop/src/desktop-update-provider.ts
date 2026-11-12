import {
  createBbDesktopVersionFeedFileName,
  type BbDesktopVersionFeedPlatform,
} from "@bb/desktop-contract";
import {
  forkDesktopUpdateSupport,
  localDesktopReleaseInfo,
  resolveDesktopLocalBuild,
} from "../scripts/desktop-local-build.fork.mjs";

type DesktopReleaseChannel = "latest" | "nightly";

interface DesktopReleaseInfo {
  appId: "dev.vbb.desktop" | "dev.vbb.desktop.local" | "dev.vbb.desktop.nightly";
  applicationName: "vbb" | "vbb Nightly" | "vbb Local";
  channel: DesktopReleaseChannel;
  iconFileName: "icon.png" | "icon-nightly.png";
  releaseTag: "desktop-latest" | "desktop-nightly";
  updateReleaseBaseUrl: string;
}

export function createDesktopReleaseInfo(
  channel: DesktopReleaseChannel,
  localBuild = false,
): DesktopReleaseInfo {
  const nightly = channel === "nightly";
  const releaseTag = nightly ? "desktop-nightly" : "desktop-latest";

  return {
    appId: nightly ? "dev.vbb.desktop.nightly" : "dev.vbb.desktop",
    applicationName: nightly ? "vbb Nightly" : "vbb",
    channel,
    iconFileName: nightly ? "icon-nightly.png" : "icon.png",
    releaseTag,
    updateReleaseBaseUrl: `https://github.com/valksor/vbb/releases/download/${releaseTag}/`,
    ...(localBuild ? localDesktopReleaseInfo() : {}),
  };
}

function resolveBuiltDesktopReleaseChannel(
  rawChannel: string | undefined,
): DesktopReleaseChannel {
  if (rawChannel === undefined || rawChannel.length === 0) {
    return "latest";
  }
  if (rawChannel === "latest" || rawChannel === "nightly") {
    return rawChannel;
  }

  throw new Error(
    `Built desktop release channel must be latest or nightly, got ${String(rawChannel)}.`,
  );
}

export const DESKTOP_RELEASE_CHANNEL = resolveBuiltDesktopReleaseChannel(
  process.env.BB_DESKTOP_RELEASE_CHANNEL,
);
const DESKTOP_LOCAL_BUILD = resolveDesktopLocalBuild({
  BB_DESKTOP_LOCAL_BUILD: process.env.BB_DESKTOP_LOCAL_BUILD,
});
const DESKTOP_SIGNED_BUILD = process.env.BB_DESKTOP_SIGNED === "1";
export const DESKTOP_RELEASE_INFO = createDesktopReleaseInfo(
  DESKTOP_RELEASE_CHANNEL,
  DESKTOP_LOCAL_BUILD,
);
const DESKTOP_UPDATE_RELEASE_BASE_URL =
  DESKTOP_RELEASE_INFO.updateReleaseBaseUrl;

export function createDesktopUpdateFeedUrl(
  platform: BbDesktopVersionFeedPlatform,
): string {
  return `${DESKTOP_UPDATE_RELEASE_BASE_URL}${createBbDesktopVersionFeedFileName(platform)}`;
}

export interface DesktopAutoUpdateFeedConfig {
  channel: DesktopReleaseChannel;
  provider: "generic";
  url: string;
}

export const DESKTOP_AUTO_UPDATE_FEED_CONFIG: DesktopAutoUpdateFeedConfig = {
  channel: DESKTOP_RELEASE_CHANNEL,
  provider: "generic",
  url: DESKTOP_UPDATE_RELEASE_BASE_URL,
};

interface DesktopUpdateSupport {
  autoUpdate: boolean;
  versionCheck: boolean;
}

interface ResolveDesktopUpdateSupportArgs {
  canReplaceAppImage: (appImagePath: string) => boolean;
  env: NodeJS.ProcessEnv;
  platform: BbDesktopVersionFeedPlatform;
  signedBuild?: boolean;
}

export function resolveDesktopUpdateSupport(
  args: ResolveDesktopUpdateSupportArgs,
): DesktopUpdateSupport {
  const forkSupport = forkDesktopUpdateSupport(args.env);
  if (DESKTOP_LOCAL_BUILD || forkSupport !== null) {
    return { autoUpdate: false, versionCheck: false };
  }
  if (!(args.signedBuild ?? DESKTOP_SIGNED_BUILD)) {
    return { autoUpdate: false, versionCheck: true };
  }
  if (args.platform === "macos" || args.platform === "windows") {
    return { autoUpdate: true, versionCheck: true };
  }

  const appImagePath = args.env.APPIMAGE?.trim() ?? "";
  if (appImagePath.length === 0) {
    return { autoUpdate: false, versionCheck: true };
  }

  return {
    autoUpdate: args.canReplaceAppImage(appImagePath),
    versionCheck: true,
  };
}
