export type PluginFetchErrorCode =
  | "git-exit"
  | "npm-exit"
  | "timeout"
  | "spawn";

export class PluginFetchError extends Error {
  readonly code: PluginFetchErrorCode;

  constructor(code: PluginFetchErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "PluginFetchError";
    this.code = code;
  }
}

export function isPluginFetchError(error: unknown): error is PluginFetchError {
  return error instanceof PluginFetchError;
}
