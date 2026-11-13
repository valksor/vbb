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
