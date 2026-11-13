import type { Space } from "@bb/server-contract";
import type { BbSdk } from "@bb/sdk";
import { BRAND_CLI } from "@bb/config/brand";
import { CliUsageError } from "../cli-usage-error.js";

type SpacesSdk = Pick<BbSdk, "experimental_spaces">;

export const NO_SPACE_KEYWORD = "none";

export async function resolveSpaceReference(
  sdk: SpacesSdk,
  reference: string,
): Promise<Space> {
  const value = reference.trim();
  const spaces = await sdk.experimental_spaces.list();
  const byId = spaces.find((space) => space.id === value);
  if (byId) return byId;
  const byName = spaces.filter((space) => space.name === value);
  if (byName.length === 1) return byName[0]!;
  const byFoldedName = spaces.filter(
    (space) => space.name.toLowerCase() === value.toLowerCase(),
  );
  if (byFoldedName.length === 1) return byFoldedName[0]!;
  if (byFoldedName.length > 1) {
    throw new CliUsageError({
      code: "space_ambiguous",
      hint: null,
      message: `Space name "${value}" is ambiguous; use one of: ${byFoldedName
        .map((space) => `${space.id} (${space.name})`)
        .join(", ")}`,
    });
  }
  throw new CliUsageError({
    code: "space_not_found",
    hint: `Run \`${BRAND_CLI} space list\` to see the Spaces.`,
    message: `No Space matches "${value}".`,
  });
}

export async function resolveSpaceId(
  sdk: SpacesSdk,
  reference: string,
): Promise<string> {
  return (await resolveSpaceReference(sdk, reference)).id;
}
