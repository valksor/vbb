import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { spaceWorkspaceHostContract } from "./contract.js";
import { SPACE_WORKSPACE_ENVIRONMENT_PROVIDER_ID } from "./provider-id.js";
import { spaceWorkspaceInputsSchema } from "./spaces.js";

export default async function spaceWorkspacePlugin(
  bb: BbPluginApi,
): Promise<void> {
  const host = bb.hosts.experimental_client({
    contract: spaceWorkspaceHostContract,
  });

  bb.experimental_environments.register({
    apiVersion: 2,
    id: SPACE_WORKSPACE_ENVIRONMENT_PROVIDER_ID,
    displayName: "Space directory",
    description:
      "Work in the shared directory of the thread's Space, without a project.",
    icon: "Folder",
    requires: { projectless: true },
    inputs: spaceWorkspaceInputsSchema,
    policy: { retireGraceMs: null },
    async create({ host: machine, inputs, report, signal }) {
      report.step("Preparing Space directory…");
      try {
        const ensured = await host.call(
          "ensureSpaceDirectory",
          {
            spaceId: inputs.spaceId,
            ...(inputs.directoryRoot === undefined
              ? {}
              : { directoryRoot: inputs.directoryRoot }),
          },
          { hostId: machine.id, signal },
        );
        return {
          status: "created",
          ownsPath: true,
          path: ensured.path,
        };
      } catch (error) {
        if (signal.aborted) throw error;
        return {
          status: "failed",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async remove() {
      return { status: "removed" };
    },
  });
}
