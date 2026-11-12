export interface NoticeGaps {
  missingText: string[];
  unknownLicense: string[];
}

export interface LicenseEntry {
  homepage?: string;
  license?: string;
  name: string;
  paths: string[];
  versions: string[];
}

export interface WriteLicenseFilesArgs {
  listLicenses?: (
    repoRoot: string,
    filters: string[],
  ) => Promise<Record<string, LicenseEntry[]>>;
  listWorkspacePackages?: (
    repoRoot: string,
  ) => Promise<Map<string, Record<string, unknown>>>;
  repoRoot: string;
  targetDir: string;
}

export function writeLicenseFiles(
  args: WriteLicenseFilesArgs,
): Promise<NoticeGaps>;
