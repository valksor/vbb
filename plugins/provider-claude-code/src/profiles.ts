import { z } from "zod";
import { validateProfilePathForm } from "./config-dir.js";
import {
  tokenProfileAuthTokenFileSchema,
  tokenProfileEnvSchema,
} from "./token-profile-rules.js";

const PROFILE_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/u;
const PROFILE_ID_MAX_LENGTH = 41;
const DISPLAY_NAME_MAX_LENGTH = 80;

const commonProfileShape = {
  id: z
    .string()
    .max(PROFILE_ID_MAX_LENGTH)
    .regex(PROFILE_ID_PATTERN, {
      message: `must match ${PROFILE_ID_PATTERN.source}`,
    }),
  displayName: z
    .string()
    .refine(
      (value) =>
        value.trim().length > 0 && value.length <= DISPLAY_NAME_MAX_LENGTH,
      {
        message: `must be non-blank and at most ${DISPLAY_NAME_MAX_LENGTH} characters`,
      },
    ),
};

const loginProfileSchema = z
  .object({
    ...commonProfileShape,
    configDir: z.string().superRefine((value, context) => {
      try {
        validateProfilePathForm(value, "claudeConfigDir");
      } catch (error) {
        context.addIssue({
          code: "custom",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  })
  .strict();

const tokenProfileSchema = z
  .object({
    ...commonProfileShape,
    authTokenFile: tokenProfileAuthTokenFileSchema,
    env: tokenProfileEnvSchema,
  })
  .strict();

export const CLAUDE_CODE_PROFILE_ICON_NAMES = ["glm", "work"] as const;

export type ClaudeCodeProfileIconName =
  (typeof CLAUDE_CODE_PROFILE_ICON_NAMES)[number];

interface ProfileIcon {
  icon?: ClaudeCodeProfileIconName;
}

export type ClaudeCodeLoginProfile = z.infer<typeof loginProfileSchema> &
  ProfileIcon;
export type ClaudeCodeTokenProfile = z.infer<typeof tokenProfileSchema> &
  ProfileIcon;
export type ClaudeCodeProfile = ClaudeCodeLoginProfile | ClaudeCodeTokenProfile;

export function isTokenProfile(
  profile: ClaudeCodeProfile,
): profile is ClaudeCodeTokenProfile {
  return "authTokenFile" in profile;
}

type ParsedProfile =
  | { profile: ClaudeCodeProfile; badIcon?: true }
  | { details: string };

function isProfileIconName(value: unknown): value is ClaudeCodeProfileIconName {
  return (
    typeof value === "string" &&
    (CLAUDE_CODE_PROFILE_ICON_NAMES as readonly string[]).includes(value)
  );
}

function splitIcon(entry: unknown): {
  entry: unknown;
  icon: { value: unknown } | undefined;
} {
  if (
    typeof entry !== "object" ||
    entry === null ||
    Array.isArray(entry) ||
    !("icon" in entry)
  ) {
    return { entry, icon: undefined };
  }
  const { icon, ...rest } = entry;
  return { entry: rest, icon: { value: icon } };
}

function parseProfile(rawEntry: unknown): ParsedProfile {
  const { entry, icon } = splitIcon(rawEntry);
  const keys =
    typeof entry === "object" && entry !== null && !Array.isArray(entry)
      ? Object.keys(entry)
      : null;
  const hasLogin = keys?.includes("configDir") === true;
  const hasToken =
    keys?.includes("authTokenFile") === true || keys?.includes("env") === true;
  if (hasLogin && hasToken) {
    return {
      details:
        "configDir cannot be combined with authTokenFile or env; a profile is either a login profile or a token profile",
    };
  }
  if (keys !== null && !hasLogin && !hasToken) {
    return {
      details:
        "needs configDir (login profile) or authTokenFile with env (token profile)",
    };
  }
  const result = (hasToken ? tokenProfileSchema : loginProfileSchema).safeParse(
    entry,
  );
  if (result.success) {
    if (icon === undefined) return { profile: result.data };
    return isProfileIconName(icon.value)
      ? { profile: { ...result.data, icon: icon.value } }
      : { profile: result.data, badIcon: true };
  }
  return {
    details: result.error.issues
      .map((issue) => {
        const field = issue.path.join(".");
        return field.length === 0 || issue.message.startsWith(field)
          ? issue.message
          : `${field} ${issue.message}`;
      })
      .join("; "),
  };
}

export interface ResolveClaudeCodeProfilesResult {
  profiles: ClaudeCodeProfile[];
  warnings: string[];
}

export function resolveClaudeCodeProfiles(
  settingValue: string | undefined,
): ResolveClaudeCodeProfilesResult {
  const profiles: ClaudeCodeProfile[] = [];
  const warnings: string[] = [];
  const trimmed = settingValue?.trim() ?? "";
  if (trimmed.length === 0) {
    return { profiles, warnings };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    warnings.push(
      `The Claude Code "profiles" setting is not valid JSON; ignoring it: ${String(error)}`,
    );
    return { profiles, warnings };
  }
  if (!Array.isArray(parsed)) {
    warnings.push(
      'The Claude Code "profiles" setting must be a JSON array; ignoring it.',
    );
    return { profiles, warnings };
  }
  const seen = new Set<string>();
  parsed.forEach((entry: unknown, index) => {
    const result = parseProfile(entry);
    if ("details" in result) {
      warnings.push(
        `Claude Code profile #${index + 1} is not valid (${result.details}); skipping it.`,
      );
      return;
    }
    if (seen.has(result.profile.id)) {
      warnings.push(
        `Claude Code profile #${index + 1} repeats the id "${result.profile.id}"; skipping it.`,
      );
      return;
    }
    if (result.badIcon === true) {
      warnings.push(
        `Claude Code profile #${index + 1} has an icon that is not a shipped icon (accepted names: ${CLAUDE_CODE_PROFILE_ICON_NAMES.join(", ")}). A save with this value is refused. A stored value of this kind shows the default icon.`,
      );
    }
    seen.add(result.profile.id);
    profiles.push(result.profile);
  });
  return { profiles, warnings };
}
