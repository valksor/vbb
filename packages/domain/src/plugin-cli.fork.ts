export const BRAND_CLI = "vbb";
export const BRAND_PRODUCT = "vbb";

export function brandCommand(rest: string): string {
  return `${BRAND_CLI} ${rest}`;
}
