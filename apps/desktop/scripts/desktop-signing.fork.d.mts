export function desktopSignedBuildFlag(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): "0" | "1";

export interface SignatureRunResult {
  output: string;
  status: number | null;
}

export interface VerifyBuiltDesktopSignatureArgs {
  list?: (args: {
    platform: NodeJS.Platform;
    productName: string;
    releaseDir: string;
  }) => Promise<string[]>;
  platform: NodeJS.Platform;
  productName: string;
  releaseDir: string;
  run?: (command: string, args: string[]) => SignatureRunResult;
}

export function listSignedArtifacts(args: {
  platform: NodeJS.Platform;
  productName: string;
  releaseDir: string;
}): Promise<string[]>;

export function verifyBuiltDesktopSignature(
  args: VerifyBuiltDesktopSignatureArgs,
): Promise<string[]>;

export function verifySignedDesktopBuild(args: {
  electronBuilderArgs: string[];
  env: NodeJS.ProcessEnv;
  productName: string;
  releaseDir: string;
  run?: (command: string, args: string[]) => SignatureRunResult;
}): Promise<string | null>;
