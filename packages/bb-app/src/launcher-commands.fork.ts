import { BRAND_APP_COMMAND_NAMES } from "@bb/config/brand";

export const LAUNCHER_COMMAND_NAMES: readonly string[] =
  BRAND_APP_COMMAND_NAMES;

export const LAUNCHER_PARSE_OPTIONS = {
  "auto-update": { type: "boolean" },
  bundled: { type: "boolean" },
  "data-dir": { type: "string" },
  "enroll-key": { type: "string" },
  "host-daemon-port": { type: "string" },
  "in-app-updates": { type: "boolean" },
  "no-in-app-updates": { type: "boolean" },
  "perf-diagnostics": { type: "boolean" },
  "host-id": { type: "string" },
  "join-code": { type: "string" },
  "server-bind-host": { type: "string" },
  "server-port": { type: "string" },
  "server-url": { type: "string" },
  help: { short: "h", type: "boolean" },
  json: { type: "boolean" },
  server: { type: "string" },
  supervise: { type: "boolean" },
} as const;
