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

type ProjectsSdk = Pick<BbSdk, "projects">;

export async function resolveProjectReferences(
  sdk: ProjectsSdk,
  references: string[],
): Promise<string[]> {
  if (references.length === 0) return [];
  const projects = await sdk.projects.list();
  return references.map((reference) => {
    const value = reference.trim();
    const byId = projects.find((project) => project.id === value);
    if (byId) return byId.id;
    const byName = projects.filter(
      (project) => project.name.toLowerCase() === value.toLowerCase(),
    );
    if (byName.length === 1) return byName[0]!.id;
    if (byName.length > 1) {
      throw new CliUsageError({
        code: "project_ambiguous",
        hint: null,
        message: `Project name "${value}" is ambiguous; use one of: ${byName
          .map((project) => `${project.id} (${project.name})`)
          .join(", ")}`,
      });
    }
    throw new CliUsageError({
      code: "project_not_found",
      hint: `Run \`${BRAND_CLI} project list\` to see the projects.`,
      message: `No project matches "${value}".`,
    });
  });
}
