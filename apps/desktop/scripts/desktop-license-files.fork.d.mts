import type {
  NoticeGaps,
  WriteLicenseFilesArgs,
} from "../../../scripts/prepare-vbb-publish.fork.mjs";

export function writeDesktopRuntimeLicenseFiles(
  args: Pick<WriteLicenseFilesArgs, "listLicenses" | "listWorkspacePackages"> & {
    desktopRoot: string;
  },
): Promise<{ bbAppRoot: string; gaps: NoticeGaps }>;
