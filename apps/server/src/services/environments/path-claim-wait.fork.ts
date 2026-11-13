import {
  findEnvironmentPathClaim,
  type DbConnection,
  type EnvironmentRow,
} from "@bb/db";

export const WAITING_FOR_PATH_PROVISIONING_MESSAGE =
  "Waiting for another thread to prepare this directory";

export class WaitForSameProviderPathClaimError extends Error {}

export function assertNotSameProviderPathClaim(
  db: DbConnection,
  args: {
    hostId: string;
    path: string;
    provisioning: EnvironmentRow;
    providerId: string;
    pluginId: string;
  },
): void {
  const claim = findEnvironmentPathClaim(
    db,
    args.hostId,
    args.path,
    args.provisioning,
  );
  if (
    claim !== null &&
    claim.ownerThreadId !== null &&
    claim.teardownStatus === null &&
    (claim.status === "creating" || claim.status === "provisioning") &&
    claim.environmentProviderId === args.providerId &&
    claim.environmentProviderPluginId === args.pluginId
  ) {
    throw new WaitForSameProviderPathClaimError(
      WAITING_FOR_PATH_PROVISIONING_MESSAGE,
    );
  }
}
