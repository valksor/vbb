export {
  parseStoredDataDir,
  satisfiesNodeEngine,
  matchesPackageManagerVersion,
  FLOCK_CONTENTION_STATUS,
  assertOperationDataDir,
  assertSupportedHost,
  assertCandidateNativeArchitecture,
  buildSandboxCommand,
  validateCandidateFetchInputs,
  candidateBuildCommands,
  candidateCommandNeedsNetwork,
  activateBootstrapRelease,
  assertPushBranch,
  createMaintenanceAdminClient,
  assertRuntimeReleaseIdentity,
  assertServiceProcessRelease,
  assertCurrentReleaseTarget,
  waitForServiceProcessRelease,
  recoverCandidateBuild,
  runUnderFlock,
  CLI_NODE_ENGINE as VPS_NODE_ENGINE,
  CLI_UPDATE_EXIT_CODES as VPS_UPDATE_EXIT_CODES,
  CliUpdateError as VpsUpdateError,
  resolveCliDataDir as resolveVpsDataDir,
  assertSupportedCliNode as assertSupportedVpsNode,
  asCliRecoveryError as asVpsRecoveryError,
  parseCliUpdateArgs as parseVpsUpdateArgs,
  activateCliRelease as activateVpsRelease,
  syncCliPlugins as syncVpsPlugins,
  resolveExplicitCli as resolveExplicitVpsCli,
  syncCliPluginsOnly as syncVpsPluginsOnly,
  validateOwnedCliRelease as validateOwnedVpsRelease,
  recoverCliRelease as recoverVpsRelease,
  updateLocalCli as updateLocalVps,
} from "./update-local-cli.fork.mjs";

import { pathToFileURL } from "node:url";
import {
  CLI_UPDATE_EXIT_CODES,
  CliUpdateError,
  runUnderFlock,
} from "./update-local-cli.fork.mjs";

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runUnderFlock(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode =
      error instanceof CliUpdateError
        ? error.exitCode
        : CLI_UPDATE_EXIT_CODES.usage;
  });
}
