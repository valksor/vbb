import type { Command } from "commander";
import { BRAND_CLI } from "@bb/config/brand";
import { action } from "../action.js";
import { CliUsageError } from "../cli-usage-error.js";
import { createCliBbSdk } from "../client.js";
import { resolveContextThreadId } from "../context-env.js";
import { columnWidths, printBorderlessTable, truncateCell } from "../table.js";
import { TEXT_FILE_HELP_SUFFIX, resolveTextInput } from "../text-input.js";
import { outputJson } from "./helpers.js";
import { resolveSpaceReference } from "./space-reference.fork.js";

type ResolveServerUrl = () => string;

interface JsonOptions {
  json?: boolean;
}

interface SpaceBriefOptions extends JsonOptions {
  brief?: string;
  briefFile?: string;
}

interface SpaceUpdateOptions extends SpaceBriefOptions {
  name?: string;
}

const MAX_TITLE_WIDTH = 60;

function readBrief(opts: SpaceBriefOptions): Promise<string | undefined> {
  return resolveTextInput({
    file: opts.briefFile,
    fileLabel: "--brief-file",
    inline: opts.brief,
    inlineLabel: "--brief",
  });
}

async function resolveShowTarget(
  sdk: ReturnType<typeof createCliBbSdk>,
  reference: string | undefined,
): Promise<string> {
  if (reference !== undefined) {
    return (await resolveSpaceReference(sdk, reference)).id;
  }
  const threadId = resolveContextThreadId();
  const thread =
    threadId === undefined ? null : await sdk.threads.get({ threadId });
  if (thread?.spaceId) return thread.spaceId;
  throw new CliUsageError({
    code: "not_in_space",
    hint: `Run \`${BRAND_CLI} space list\` to see the Spaces.`,
    message: "This thread is not in a Space; pass a Space id or name",
  });
}

export function registerSpaceCommands(
  program: Command,
  getUrl: ResolveServerUrl,
): void {
  const space = program
    .command("space")
    .description("Groups of threads from any project that share one goal");

  space
    .command("list")
    .description("List Spaces")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOptions) => {
        const spaces = await createCliBbSdk(getUrl()).experimental_spaces.list();
        if (outputJson(opts, spaces)) return;
        if (spaces.length === 0) {
          console.log("No Spaces found");
          return;
        }
        const rows = spaces.map((entry) => [
          entry.id,
          truncateCell(entry.name, MAX_TITLE_WIDTH),
          entry.directory,
        ]);
        printBorderlessTable(
          {
            head: ["ID", "Name", "Directory"],
            colWidths: columnWidths(rows, [4, 5, 9]),
          },
          rows,
        );
      }),
    );

  space
    .command("create <name>")
    .description("Create a Space")
    .option("--brief <text>", "Shared goal and notes for the Space")
    .option(
      "--brief-file <path>",
      `Read the brief from a file; ${TEXT_FILE_HELP_SUFFIX}`,
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (name: string, opts: SpaceBriefOptions) => {
        const brief = await readBrief(opts);
        const created = await createCliBbSdk(
          getUrl(),
        ).experimental_spaces.create({
          name,
          ...(brief === undefined ? {} : { brief }),
        });
        if (outputJson(opts, created)) return;
        console.log(`Space created: ${created.id}`);
        console.log(`Name: ${created.name}`);
        console.log(`Directory: ${created.directory}`);
      }),
    );

  space
    .command("show [id-or-name]")
    .description(
      "Show a Space: brief, threads and summaries (defaults to the current thread's Space)",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (reference: string | undefined, opts: JsonOptions) => {
        const sdk = createCliBbSdk(getUrl());
        const id = await resolveShowTarget(sdk, reference);
        const detail = await sdk.experimental_spaces.get({ id });
        if (outputJson(opts, detail)) return;
        console.log(`Space: ${detail.name} (${detail.id})`);
        console.log(`Directory: ${detail.directory}`);
        console.log(`Brief last edited by: ${detail.briefUpdatedBy ?? "user"}`);
        console.log("");
        console.log("Brief:");
        console.log(detail.brief.length > 0 ? detail.brief : "(empty)");
        console.log("");
        console.log(`Threads: ${detail.threads.length}`);
        if (detail.threads.length > 0) {
          const rows = detail.threads.map((thread) => [
            thread.id,
            truncateCell(thread.title ?? "-", MAX_TITLE_WIDTH),
            truncateCell(thread.projectName, MAX_TITLE_WIDTH),
            thread.archivedAt === null ? thread.status : "archived",
          ]);
          printBorderlessTable(
            {
              head: ["ID", "Title", "Project", "Status"],
              colWidths: columnWidths(rows, [4, 5, 7, 12]),
            },
            rows,
          );
        }
        if (detail.summaries.length > 0) {
          console.log("Summaries (model-generated):");
          for (const summary of detail.summaries) {
            console.log(`  ${summary.threadId}: ${summary.summary}`);
          }
        }
      }),
    );

  space
    .command("update <id-or-name>")
    .description("Rename a Space or change its brief")
    .option("--name <name>", "New Space name")
    .option("--brief <text>", "Replace the brief")
    .option(
      "--brief-file <path>",
      `Replace the brief from a file; ${TEXT_FILE_HELP_SUFFIX}`,
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (reference: string, opts: SpaceUpdateOptions) => {
        const brief = await readBrief(opts);
        if (opts.name === undefined && brief === undefined) {
          throw new CliUsageError({
            code: "missing_required",
            hint: null,
            message: "No changes requested. Provide --name, --brief, or --brief-file.",
          });
        }
        const sdk = createCliBbSdk(getUrl());
        const target = await resolveSpaceReference(sdk, reference);
        const updated = await sdk.experimental_spaces.update({
          id: target.id,
          ...(opts.name === undefined ? {} : { name: opts.name }),
          ...(brief === undefined ? {} : { brief }),
        });
        if (outputJson(opts, updated)) return;
        console.log(`Space updated: ${updated.name} (${updated.id})`);
      }),
    );

  space
    .command("delete <id-or-name>")
    .description("Delete a Space; its threads go back to their projects")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (reference: string, opts: JsonOptions) => {
        const sdk = createCliBbSdk(getUrl());
        const target = await resolveSpaceReference(sdk, reference);
        const result = await sdk.experimental_spaces.delete({ id: target.id });
        if (outputJson(opts, result)) return;
        console.log(
          `Deleted Space ${target.name}. Its threads are back in their projects. The directory ${result.directory} was kept.`,
        );
      }),
    );
}
