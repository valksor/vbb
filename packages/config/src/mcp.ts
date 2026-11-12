import { parse, visit, type ParseError } from "jsonc-parser";
import { z } from "zod";

const httpUrlSchema = z.string().refine(
  (value) => {
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:";
    } catch {
      return false;
    }
  },
  { error: "Expected an HTTP(S) URL" },
);

const mcpOAuthRawSchema = z
  .object({
    clientId: z.string().min(1).optional(),
    clientMetadataUrl: httpUrlSchema.optional(),
    clientSecret: z.string().optional(),
    scopes: z.array(z.string()).optional(),
  })
  .strict();

const mcpStdioRawSchema = z
  .object({
    args: z.array(z.string()).optional(),
    command: z.string().min(1),
    env: z.record(z.string(), z.string()).optional(),
    type: z.literal("stdio").optional(),
  })
  .strict();

const mcpHttpRawSchema = z
  .object({
    headers: z.record(z.string(), z.string()).optional(),
    oauth: mcpOAuthRawSchema.nullable().optional(),
    type: z.literal("http"),
    url: httpUrlSchema,
  })
  .strict();

const mcpSseRawSchema = z
  .object({
    headers: z.record(z.string(), z.string()).optional(),
    oauth: mcpOAuthRawSchema.nullable().optional(),
    type: z.literal("sse"),
    url: httpUrlSchema,
  })
  .strict();

const mcpServerRawSchema = z.union([
  mcpStdioRawSchema,
  mcpHttpRawSchema,
  mcpSseRawSchema,
]);

export const mcpConfigSchema = z
  .object({
    mcpServers: z.record(z.string().min(1), mcpServerRawSchema).optional(),
  })
  .strict();

const mcpConfigEnvelopeSchema = z
  .object({
    mcpServers: z.record(z.string().min(1), z.unknown()).optional(),
  })
  .strict();

const recordSchema = z.record(z.string(), z.unknown());

const mcpOAuthConfigSchema = z
  .object({
    clientId: z.string().min(1).nullable(),
    clientMetadataUrl: httpUrlSchema.nullable(),
    clientSecret: z.string().nullable(),
    scopes: z.array(z.string()),
  })
  .strict();

const mcpStdioConfigSchema = z
  .object({
    args: z.array(z.string()),
    command: z.string().min(1),
    env: z.record(z.string(), z.string()),
    type: z.literal("stdio"),
  })
  .strict();

const mcpHttpConfigSchema = z
  .object({
    headers: z.record(z.string(), z.string()),
    oauth: mcpOAuthConfigSchema.nullable(),
    type: z.literal("http"),
    url: httpUrlSchema,
  })
  .strict();

const mcpSseConfigSchema = z
  .object({
    headers: z.record(z.string(), z.string()),
    oauth: mcpOAuthConfigSchema.nullable(),
    type: z.literal("sse"),
    url: httpUrlSchema,
  })
  .strict();

const mcpServerConfigSchema = z.discriminatedUnion("type", [
  mcpStdioConfigSchema,
  mcpHttpConfigSchema,
  mcpSseConfigSchema,
]);

export const normalizedMcpConfigSchema = z
  .object({
    mcpServers: z.record(z.string().min(1), mcpServerConfigSchema),
  })
  .strict();

export type McpOAuthConfig = z.infer<typeof mcpOAuthConfigSchema>;
export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;
export type McpConfig = z.infer<typeof normalizedMcpConfigSchema>;

const parserOptions = { allowTrailingComma: false, disallowComments: true };

function formatPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((formatted, segment) => {
    if (typeof segment === "number") return `${formatted}[${segment}]`;
    if (typeof segment === "symbol") return `${formatted}[${String(segment)}]`;
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(segment)
      ? `${formatted}.${segment}`
      : `${formatted}[${JSON.stringify(segment)}]`;
  }, "$");
}

function objectKeyPaths(text: string) {
  const keysByObjectPath = new Map<string, Set<string>>();
  let duplicate: string | null = null;
  let invalid: string | null = null;
  visit(
    text,
    {
      onObjectProperty(property, _offset, _length, _line, _column, path) {
        const parentPath = path();
        const key = formatPath(parentPath);
        const keys = keysByObjectPath.get(key) ?? new Set<string>();
        if (property === "__proto__" && invalid === null) {
          invalid = formatPath([...parentPath, property]);
        }
        if (keys.has(property) && duplicate === null) {
          duplicate = formatPath([...parentPath, property]);
        }
        keys.add(property);
        keysByObjectPath.set(key, keys);
      },
    },
    parserOptions,
  );
  return { duplicate, invalid };
}

function normalizeOAuth(
  oauth: z.infer<typeof mcpOAuthRawSchema> | null | undefined,
): McpOAuthConfig | null {
  if (oauth === null || oauth === undefined) return null;
  return mcpOAuthConfigSchema.parse({
    clientId: oauth.clientId ?? null,
    clientMetadataUrl: oauth.clientMetadataUrl ?? null,
    clientSecret: oauth.clientSecret ?? null,
    scopes: oauth.scopes ?? [],
  });
}

function normalizeServer(
  server: z.infer<typeof mcpServerRawSchema>,
): McpServerConfig {
  if (server.type === "http" || server.type === "sse") {
    return mcpServerConfigSchema.parse({
      headers: server.headers ?? {},
      oauth: normalizeOAuth(server.oauth),
      type: server.type,
      url: server.url,
    });
  }
  return mcpServerConfigSchema.parse({
    args: server.args ?? [],
    command: server.command,
    env: server.env ?? {},
    type: "stdio",
  });
}

function schemaError(
  path: string,
  issues: readonly z.core.$ZodIssue[],
  prefix: readonly PropertyKey[] = [],
): Error {
  return new Error(
    issues
      .flatMap((issue) => {
        const issuePath = [...prefix, ...issue.path];
        if (issue.code === "unrecognized_keys") {
          return issue.keys.map(
            (key) =>
              `Invalid MCP configuration at ${path}: ${formatPath([...issuePath, key])} (${issue.code}).`,
          );
        }
        return [
          `Invalid MCP configuration at ${path}: ${formatPath(issuePath)} (${issue.code}).`,
        ];
      })
      .join("\n"),
  );
}

function parseRawServer(
  server: unknown,
  path: string,
  name: string,
): z.infer<typeof mcpServerRawSchema> {
  const fields = recordSchema.safeParse(server);
  const type = fields.success ? fields.data.type : undefined;
  const schema =
    type === "http"
      ? mcpHttpRawSchema
      : type === "sse"
        ? mcpSseRawSchema
        : mcpStdioRawSchema;
  const parsed = schema.safeParse(server);
  if (!parsed.success) {
    throw schemaError(path, parsed.error.issues, ["mcpServers", name]);
  }
  return parsed.data;
}

export function parseMcpConfig(text: string, path: string): McpConfig {
  const parseErrors: ParseError[] = [];
  const rawConfig: unknown = parse(text, parseErrors, parserOptions);
  if (parseErrors.length > 0) {
    throw new Error(`Invalid MCP configuration at ${path}: invalid JSON.`);
  }

  const { duplicate, invalid } = objectKeyPaths(text);
  if (duplicate !== null) {
    throw new Error(
      `Invalid MCP configuration at ${path}: duplicate object key at ${duplicate}.`,
    );
  }
  if (invalid !== null)
    throw new Error(
      `Invalid MCP configuration at ${path}: ${invalid} (invalid_key).`,
    );

  const parsed = mcpConfigEnvelopeSchema.safeParse(rawConfig);
  if (!parsed.success) throw schemaError(path, parsed.error.issues);

  const mcpServers: Record<string, McpServerConfig> = {};
  for (const [name, server] of Object.entries(parsed.data.mcpServers ?? {})) {
    mcpServers[name] = normalizeServer(parseRawServer(server, path, name));
  }
  return normalizedMcpConfigSchema.parse({ mcpServers });
}
