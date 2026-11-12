export const BRAND_CLI = "vbb";
export const BRAND_PRODUCT = "vbb";

export function brandCommand(rest: string): string {
  return `${BRAND_CLI} ${rest}`;
}

export const BRAND_APP_COMMANDS: readonly string[] = [
  "start",
  "stop",
  "config",
  "env",
  "client",
  "host-daemon",
];
