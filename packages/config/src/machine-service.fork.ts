import { readFile } from "node:fs/promises";
import {
  BRAND_CLI,
  BRAND_PRODUCT,
  BRAND_PRODUCT_ENV_NAME,
} from "./brand.fork.js";

const LAUNCHD_PRODUCT_PATTERN = new RegExp(
  `<key>${BRAND_PRODUCT_ENV_NAME}</key>\\s*<string>${BRAND_PRODUCT}</string>`,
  "u",
);
const SYSTEMD_PRODUCT_PATTERN = new RegExp(
  `^Environment="${BRAND_PRODUCT_ENV_NAME}=${BRAND_PRODUCT}"\\s*$`,
  "mu",
);

export function hasMachineServiceProductMarker(content: string): boolean {
  return (
    LAUNCHD_PRODUCT_PATTERN.test(content) ||
    SYSTEMD_PRODUCT_PATTERN.test(content)
  );
}

export function formatUnmarkedMachineServiceMessage(dataDir: string): string {
  return `A machine service ${BRAND_CLI} did not write (official bb or an older build) uses this data dir (${dataDir}). Remove it there first, or use a separate data dir.`;
}

export async function assertMachineServiceOwnedByBrand(args: {
  dataDir: string;
  serviceFile: string;
}): Promise<void> {
  const content = await readFile(args.serviceFile, "utf8");
  if (!hasMachineServiceProductMarker(content)) {
    throw new Error(formatUnmarkedMachineServiceMessage(args.dataDir));
  }
}
