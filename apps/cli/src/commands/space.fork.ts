import type { Command } from "commander";
import { BRAND_CLI } from "@bb/config/brand";
import { action } from "../action.js";
import { CliUsageError } from "../cli-usage-error.js";
import { createCliBbSdk } from "../client.js";
import { resolveContextThreadId } from "../context-env.js";
import { columnWidths, printBorderlessTable, truncateCell } from "../table.js";
import { TEXT_FILE_HELP_SUFFIX, resolveTextInput } from "../text-input.js";
import { collectOption } from "./helpers.js";
import { outputJson } from "../command-result.js";
import {
  resolveProjectReferences,
  resolveSpaceReference,
} from "./space-reference.fork.js";

type ResolveServerUrl = () => string;

interface JsonOptions {
  json?: boolean;
}

interface SpaceBriefOptions extends JsonOptions {
  brief?: string;
  briefFile?: string;
}

interface SpaceCreateOptions extends SpaceBriefOptions {
  directory?: string;
  project: string[];
}

interface SpaceUpdateOptions extends SpaceCreateOptions {
  clearDirectory?: boolean;
  clearProjects?: boolean;
  name?: string;
}

interface SpaceListOptions extends JsonOptions {
  archived?: boolean;
}

const MAX_TITLE_WIDTH = 60;
const DIRECTORY_OPTION_HELP =
  "Directory on the server's machine; `~/` is allowed. The Space works in <directory>/.bb/spaces/<id>. Cannot change once a project-less thread uses it";
const PROJECT_OPTION_HELP =
  "Allowed project id or name (repeatable). With none, any project is allowed";

function formatProjectIds(projectIds: string[]): string {
  return projectIds.length === 0
    ? "(none: any project is allowed)"
    : projectIds.join(", ");
}

function conflictingOptions(first: string, second: string): CliUsageError {
  return new CliUsageError({
    code: "conflicting_options",
    hint: null,
    message: `Use either ${first} or ${second}, not both.`,
  });
}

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
    .option("--archived", "Include archived Spaces")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: SpaceListOptions) => {
        const spaces = (
          await createCliBbSdk(getUrl()).experimental_spaces.list()
        ).filter((entry) => opts.archived === true || entry.archivedAt === null);
        if (outputJson(opts, spaces)) return;
        if (spaces.length === 0) {
          console.log("No Spaces found");
          return;
        }
        const rows = spaces.map((entry) => [
          entry.id,
          truncateCell(
            entry.archivedAt === null ? entry.name : `${entry.name} (archived)`,
            MAX_TITLE_WIDTH,
          ),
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
    .option("--directory <path>", DIRECTORY_OPTION_HELP)
    .option("--project <id-or-name>", PROJECT_OPTION_HELP, collectOption, [])
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (name: string, opts: SpaceCreateOptions) => {
        const brief = await readBrief(opts);
        const sdk = createCliBbSdk(getUrl());
        const projectIds = await resolveProjectReferences(sdk, opts.project);
        const created = await sdk.experimental_spaces.create({
          name,
          ...(brief === undefined ? {} : { brief }),
          ...(opts.directory === undefined
            ? {}
            : { directoryRoot: opts.directory }),
          ...(projectIds.length === 0 ? {} : { projectIds }),
        });
        if (outputJson(opts, created)) return;
        console.log(`Space created: ${created.id}`);
        console.log(`Name: ${created.name}`);
        console.log(`Directory: ${created.directory}`);
        console.log(`Allowed projects: ${formatProjectIds(created.projectIds)}`);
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
        console.log(`Directory root: ${detail.directoryRoot ?? "(none)"}`);
        console.log(`Directory: ${detail.directory}`);
        console.log(`Directory locked: ${detail.directoryLocked ? "yes" : "no"}`);
        console.log(`Allowed projects: ${formatProjectIds(detail.projectIds)}`);
        console.log(
          `Archived: ${detail.archivedAt === null ? "no" : new Date(detail.archivedAt).toISOString()}`,
        );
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
    .description(
      "Rename a Space or change its brief, directory or allowed projects",
    )
    .option("--name <name>", "New Space name")
    .option("--brief <text>", "Replace the brief")
    .option(
      "--brief-file <path>",
      `Replace the brief from a file; ${TEXT_FILE_HELP_SUFFIX}`,
    )
    .option("--directory <path>", DIRECTORY_OPTION_HELP)
    .option("--clear-directory", "Remove the directory root")
    .option(
      "--project <id-or-name>",
      `${PROJECT_OPTION_HELP}; replaces the list`,
      collectOption,
      [],
    )
    .option("--clear-projects", "Remove every allowed project")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (reference: string, opts: SpaceUpdateOptions) => {
        const brief = await readBrief(opts);
        if (opts.directory !== undefined && opts.clearDirectory === true) {
          throw conflictingOptions("--directory", "--clear-directory");
        }
        if (opts.project.length > 0 && opts.clearProjects === true) {
          throw conflictingOptions("--project", "--clear-projects");
        }
        if (
          opts.name === undefined &&
          brief === undefined &&
          opts.directory === undefined &&
          opts.clearDirectory !== true &&
          opts.project.length === 0 &&
          opts.clearProjects !== true
        ) {
          throw new CliUsageError({
            code: "missing_required",
            hint: null,
            message:
              "No changes requested. Provide --name, --brief, --brief-file, --directory, --clear-directory, --project, or --clear-projects.",
          });
        }
        const sdk = createCliBbSdk(getUrl());
        const target = await resolveSpaceReference(sdk, reference);
        const projectIds = await resolveProjectReferences(sdk, opts.project);
        const updated = await sdk.experimental_spaces.update({
          id: target.id,
          ...(opts.name === undefined ? {} : { name: opts.name }),
          ...(brief === undefined ? {} : { brief }),
          ...(opts.directory === undefined
            ? {}
            : { directoryRoot: opts.directory }),
          ...(opts.clearDirectory === true ? { directoryRoot: null } : {}),
          ...(projectIds.length === 0 ? {} : { projectIds }),
          ...(opts.clearProjects === true ? { projectIds: [] } : {}),
        });
        if (outputJson(opts, updated)) return;
        console.log(`Space updated: ${updated.name} (${updated.id})`);
      }),
    );

  for (const archived of [true, false]) {
    const verb = archived ? "archive" : "unarchive";
    space
      .command(`${verb} <id-or-name>`)
      .description(
        archived
          ? "Archive a Space: it refuses new threads and moves into it; existing threads keep working"
          : "Unarchive a Space",
      )
      .option("--json", "Print machine-readable JSON output")
      .action(
        action(async (reference: string, opts: JsonOptions) => {
          const sdk = createCliBbSdk(getUrl());
          const target = await resolveSpaceReference(sdk, reference);
          const updated = await sdk.experimental_spaces.update({
            id: target.id,
            archived,
          });
          if (outputJson(opts, updated)) return;
          console.log(
            `Space ${archived ? "archived" : "unarchived"}: ${updated.name} (${updated.id})`,
          );
        }),
      );
  }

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
