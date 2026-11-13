import { mkdir } from "node:fs/promises";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { spaceWorkspaceHostContract } from "./contract.js";
import { resolveSpaceDirectory } from "./host/paths.js";

export function createSpaceWorkspaceHostEntry() {
  return experimental_defineHostEntry({
    contract: spaceWorkspaceHostContract,
    handlers: {
      async ensureSpaceDirectory(input, context) {
        const target = resolveSpaceDirectory({
          rootDataDir:
            context.experimental_paths.internal_DO_NOT_USE_rootDataDir,
          spaceId: input.spaceId,
        });
        await mkdir(target, { recursive: true });
        return { path: target };
      },
    },
  });
}

export default createSpaceWorkspaceHostEntry();
