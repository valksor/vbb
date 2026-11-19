import { Command } from "commander";
import { action } from "../../action.js";
import { createCliBbSdk } from "../../client.js";
import { requireTextInput } from "../../text-input.js";
import { requireThreadIdOrSelf } from "../helpers.js";
import { outputJson, reportCommandResult } from "../../command-result.js";

interface ThreadMcpTargetOptions {
  self?: boolean;
  json?: boolean;
}

interface ThreadMcpSessionOptions extends ThreadMcpTargetOptions {
  session?: string;
}

interface ThreadMcpAuthFinishOptions extends ThreadMcpTargetOptions {
  callbackFile?: string;
  cancel?: boolean;
}

interface ThreadMcpReadOptions extends ThreadMcpSessionOptions {
  uri?: string;
  template?: string;
  arg?: string[];
}

interface ThreadMcpPromptResolveOptions extends ThreadMcpSessionOptions {
  arg?: string[];
}

function collectArg(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function parseMcpArguments(
  values: readonly string[] | undefined,
): Record<string, string> {
  const argumentsByName = Object.create(null) as Record<string, string>;
  for (const value of values ?? []) {
    const separator = value.indexOf("=");
    const name = separator === -1 ? "" : value.slice(0, separator);
    if (name.length === 0) {
      throw new Error(`Invalid argument '${value}'. Use name=value.`);
    }
    if (Object.hasOwn(argumentsByName, name)) {
      throw new Error(`Argument '${name}' was provided more than once.`);
    }
    argumentsByName[name] = value.slice(separator + 1);
  }
  return argumentsByName;
}

function requireSessionId(opts: ThreadMcpSessionOptions): string {
  if (opts.session !== undefined) return opts.session;
  throw new Error("Missing required option '--session <session-id>'.");
}

export function registerMcpCommands(
  parent: Command,
  getUrl: () => string,
): void {
  const mcp = parent
    .command("mcp")
    .description("Use MCP resources and prompts");
  const auth = mcp.command("auth").description("Manage MCP authorization");
  const resources = mcp.command("resources").description("Read MCP resources");
  const prompts = mcp.command("prompts").description("Resolve MCP prompts");

  auth
    .command("start <server> [id]")
    .description("Start authorization for an MCP server")
    .requiredOption("--session <session-id>", "MCP session ID")
    .option("--self", "Use the current thread")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          serverName: string,
          id: string | undefined,
          opts: ThreadMcpSessionOptions,
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const response = await createCliBbSdk(
            getUrl(),
          ).threads.experimental_mcp.auth.start({
            serverName,
            sessionId: requireSessionId(opts),
            threadId,
          });
          if (outputJson(opts, response)) return;
          if (response.state === "authorized") {
            console.log(`Connected to ${serverName}.`);
            return;
          }
          console.log(`Open this URL to sign in to ${serverName}:`);
          console.log(response.authorizationUrl);
        },
      ),
    );

  auth
    .command("finish <attempt-id> [id]")
    .description("Finish or cancel MCP authorization")
    .option(
      "--callback-file <path>",
      "Read the OAuth callback URL from a file or stdin (-)",
    )
    .option("--cancel", "Cancel the authorization attempt")
    .option("--self", "Use the current thread")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          attemptId: string,
          id: string | undefined,
          opts: ThreadMcpAuthFinishOptions,
        ) => {
          if ((opts.callbackFile === undefined) === (opts.cancel !== true)) {
            throw new Error("Use exactly one of --callback-file or --cancel.");
          }
          const threadId = requireThreadIdOrSelf(id, opts);
          const response = await createCliBbSdk(
            getUrl(),
          ).threads.experimental_mcp.auth.finish(
            opts.cancel === true
              ? { attemptId, outcome: "cancelled", threadId }
              : {
                  attemptId,
                  callbackUrl: await requireTextInput({
                    file: opts.callbackFile,
                    fileLabel: "--callback-file",
                    inline: undefined,
                    inlineLabel: "--callback-url",
                  }),
                  outcome: "callback",
                  threadId,
                },
          );
          reportCommandResult(opts, response, {
            text: () => console.log(
              response.state === "cancelled"
                ? "Sign-in was cancelled."
                : "MCP authorization completed.",
            ),
            failure: null,
          });
        },
      ),
    );

  auth
    .command("disconnect <server> [id]")
    .description("Disconnect an MCP server")
    .requiredOption("--session <session-id>", "MCP session ID")
    .option("--self", "Use the current thread")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          serverName: string,
          id: string | undefined,
          opts: ThreadMcpSessionOptions,
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const response = await createCliBbSdk(
            getUrl(),
          ).threads.experimental_mcp.auth.disconnect({
            serverName,
            sessionId: requireSessionId(opts),
            threadId,
          });
          if (outputJson(opts, response)) return;
          console.log(`Disconnected from ${serverName}.`);
        },
      ),
    );

  resources
    .command("list [id]")
    .description("List MCP resources and templates")
    .option("--self", "Use the current thread")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string | undefined, opts: ThreadMcpTargetOptions) => {
        const threadId = requireThreadIdOrSelf(id, opts);
        const catalog = await createCliBbSdk(
          getUrl(),
        ).threads.experimental_mcp.resources.list({ threadId });
        if (outputJson(opts, catalog)) return;
        for (const resource of catalog.resources) {
          console.log(
            `${resource.serverName}: ${resource.name} (${resource.uri})`,
          );
        }
        for (const template of catalog.resourceTemplates) {
          console.log(
            `${template.serverName}: ${template.name} (${template.uriTemplate})`,
          );
        }
      }),
    );

  resources
    .command("read <server> [id]")
    .description("Read an MCP resource or resource template")
    .requiredOption("--session <session-id>", "MCP session ID")
    .option("--uri <uri>", "Resource URI")
    .option("--template <uri-template>", "Resource URI template")
    .option("--arg <name=value>", "Template argument (repeatable)", collectArg)
    .option("--self", "Use the current thread")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          serverName: string,
          id: string | undefined,
          opts: ThreadMcpReadOptions,
        ) => {
          if ((opts.uri === undefined) === (opts.template === undefined)) {
            throw new Error("Use exactly one of --uri or --template.");
          }
          if (opts.uri !== undefined && (opts.arg?.length ?? 0) > 0) {
            throw new Error("Use --arg only with --template.");
          }
          const threadId = requireThreadIdOrSelf(id, opts);
          const sdk = createCliBbSdk(getUrl());
          if (opts.uri !== undefined) {
            const snapshot = await sdk.threads.experimental_mcp.resources.read({
              serverName,
              sessionId: requireSessionId(opts),
              threadId,
              uri: opts.uri,
            });
            if (outputJson(opts, snapshot)) return;
            console.log(JSON.stringify(snapshot, null, 2));
            return;
          }
          const uriTemplate = opts.template;
          if (uriTemplate === undefined) {
            throw new Error("Use exactly one of --uri or --template.");
          }
          const snapshot = await sdk.threads.experimental_mcp.resources.read({
            serverName,
            sessionId: requireSessionId(opts),
            threadId,
            uriTemplate,
            variables: parseMcpArguments(opts.arg),
          });
          if (outputJson(opts, snapshot)) return;
          console.log(JSON.stringify(snapshot, null, 2));
        },
      ),
    );

  prompts
    .command("list [id]")
    .description("List MCP prompts")
    .option("--self", "Use the current thread")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string | undefined, opts: ThreadMcpTargetOptions) => {
        const threadId = requireThreadIdOrSelf(id, opts);
        const catalog = await createCliBbSdk(
          getUrl(),
        ).threads.experimental_mcp.prompts.list({ threadId });
        if (outputJson(opts, catalog)) return;
        for (const prompt of catalog.prompts) {
          console.log(`${prompt.serverName}: ${prompt.commandName}`);
        }
      }),
    );

  prompts
    .command("resolve <server> <name> [id]")
    .description("Resolve an MCP prompt without sending it")
    .requiredOption("--session <session-id>", "MCP session ID")
    .option("--arg <name=value>", "Prompt argument (repeatable)", collectArg)
    .option("--self", "Use the current thread")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          serverName: string,
          name: string,
          id: string | undefined,
          opts: ThreadMcpPromptResolveOptions,
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const snapshot = await createCliBbSdk(
            getUrl(),
          ).threads.experimental_mcp.prompts.resolve({
            arguments: parseMcpArguments(opts.arg),
            name,
            serverName,
            sessionId: requireSessionId(opts),
            threadId,
          });
          if (outputJson(opts, snapshot)) return;
          console.log(JSON.stringify(snapshot, null, 2));
        },
      ),
    );
}
