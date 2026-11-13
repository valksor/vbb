export {
  parseInstallArgs,
  createEnvironmentFile,
  canonicalizeExistingDataDir,
  createSystemdUnit,
  lingeringRemediation,
  installLocalCliService as installLocalVpsService,
} from "./install-local-cli-service.fork.mjs";

import { pathToFileURL } from "node:url";
import { installLocalCliService } from "./install-local-cli-service.fork.mjs";

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  installLocalCliService(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 3;
  });
}
