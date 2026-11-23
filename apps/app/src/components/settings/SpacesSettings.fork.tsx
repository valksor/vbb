import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  SPACE_BRIEF_MAX_LENGTH,
  SPACE_NAME_MAX_LENGTH,
  type CreateSpaceRequest,
  type Space,
  type UpdateSpaceRequest,
} from "@bb/server-contract";
import { Button } from "@bb/shared-ui/button";
import { Checkbox } from "@bb/shared-ui/checkbox";
import { Input } from "@bb/shared-ui/input";
import { Label } from "@bb/shared-ui/label";
import { Textarea } from "@bb/shared-ui/textarea";
import { SettingsSection } from "@/components/ui/settings-section";
import { useCreateSpace, useUpdateSpace } from "@/hooks/mutations/spaces.fork";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import {
  useLocalPathPicker,
  usePathPickerHost,
} from "@/hooks/useLocalPathPicker";
import { getHttpErrorMessage } from "@/lib/http-error";
import { pluralize } from "@/lib/pluralize";
import { BbHttpError } from "@/lib/sdk";

const DIRECTORY_HELP =
  "Directory on the bb server's machine. `~/` is allowed. bb creates `.bb/spaces/<space id>` inside it. `.bb/skills` and `.bb/AGENTS.md` there are not loaded. Leave empty to use bb's data directory.";
const DIRECTORY_LOCKED_HELP =
  "Already used by this Space's threads. Create a new Space to use another directory.";
const PROJECTS_HELP =
  "Empty: any project is allowed and routing is off. Not empty: threads in this Space must be in these projects or have no project, and a message typed in the Space with no project is routed to them.";
const ROUTING_HELP =
  "Routed threads use each project's remembered provider and model. The coordinator runs on the provider you pick in the composer and receives every request and the allowed-project list. For a Space with work projects, start the coordinator on the work provider.";
const SAVE_FALLBACK_MESSAGE = "Could not save the Space.";

interface ProjectOption {
  id: string;
  name: string;
}

type ErrorField = "name" | "directory" | "projects" | "form";

interface FormError {
  field: ErrorField;
  message: string;
}

interface SpaceDraft {
  name: string;
  brief: string;
  directory: string;
  projectIds: string[];
}

function sortByName(spaces: readonly Space[]): Space[] {
  return [...spaces].sort(
    (left, right) =>
      left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
  );
}

function describeAllowedProjects(space: Space): string {
  return space.projectIds.length === 0
    ? "Any project, routing off"
    : pluralize(space.projectIds.length, "allowed project");
}

function draftOf(space: Space | null): SpaceDraft {
  return {
    name: space?.name ?? "",
    brief: space?.brief ?? "",
    directory: space?.directoryRoot ?? "",
    projectIds: space === null ? [] : [...space.projectIds],
  };
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}

function buildCreateRequest(draft: SpaceDraft): CreateSpaceRequest {
  const directoryRoot = draft.directory.trim();
  return {
    name: draft.name.trim(),
    ...(draft.brief === "" ? {} : { brief: draft.brief }),
    ...(directoryRoot === "" ? {} : { directoryRoot }),
    ...(draft.projectIds.length === 0 ? {} : { projectIds: draft.projectIds }),
  };
}

function buildUpdateRequest(
  space: Space,
  draft: SpaceDraft,
): UpdateSpaceRequest {
  const name = draft.name.trim();
  const directoryRoot = draft.directory.trim();
  return {
    id: space.id,
    ...(name === space.name ? {} : { name }),
    ...(draft.brief === space.brief ? {} : { brief: draft.brief }),
    ...(space.directoryLocked || directoryRoot === (space.directoryRoot ?? "")
      ? {}
      : { directoryRoot: directoryRoot === "" ? null : directoryRoot }),
    ...(sameIds(draft.projectIds, space.projectIds)
      ? {}
      : { projectIds: draft.projectIds }),
  };
}

function toFormError(
  error: unknown,
  request: CreateSpaceRequest | UpdateSpaceRequest | null,
): FormError {
  if (!(error instanceof BbHttpError)) {
    return {
      field: "form",
      message: error instanceof Error ? error.message : SAVE_FALLBACK_MESSAGE,
    };
  }
  const message = getHttpErrorMessage(error) ?? SAVE_FALLBACK_MESSAGE;
  if (error.status === 409 && error.code === "space_name_conflict") {
    return { field: "name", message };
  }
  if (error.status === 409 && error.code === "space_directory_in_use") {
    return { field: "directory", message };
  }
  if (error.status === 400 && error.code === "invalid_request") {
    const sentDirectory = request !== null && "directoryRoot" in request;
    const sentProjects = request !== null && "projectIds" in request;
    if (sentDirectory && !sentProjects) return { field: "directory", message };
    if (sentProjects && !sentDirectory) return { field: "projects", message };
  }
  return { field: "form", message };
}

function FieldError({ id, message }: { id: string; message: string | null }) {
  if (message === null) return null;
  return (
    <p id={id} role="alert" className="text-xs text-destructive">
      {message}
    </p>
  );
}

function joinIds(...ids: (string | undefined)[]): string | undefined {
  const present = ids.filter((id): id is string => id !== undefined);
  return present.length === 0 ? undefined : present.join(" ");
}

type SpaceFormProps = {
  projects: readonly ProjectOption[];
  onCancel: () => void;
} & (
  | {
      space: null;
      onSave: (request: CreateSpaceRequest) => Promise<unknown>;
    }
  | {
      space: Space;
      onSave: (request: UpdateSpaceRequest) => Promise<unknown>;
      onArchive: () => Promise<unknown>;
    }
);

function SpaceForm(props: SpaceFormProps) {
  const { projects, onCancel, space } = props;
  const [draft, setDraft] = useState(() => draftOf(space));
  const [error, setError] = useState<FormError | null>(null);
  const [pending, setPending] = useState(false);
  const ids = {
    name: useId(),
    brief: useId(),
    directory: useId(),
    directoryHelp: useId(),
    projects: useId(),
    projectsHelp: useId(),
    nameError: useId(),
    directoryError: useId(),
    projectsError: useId(),
    formError: useId(),
  };
  const picker = useLocalPathPicker({
    isPending: pending,
    submit: ({ path, closeDialog }) => {
      setDraft((current) => ({ ...current, directory: path }));
      closeDialog();
    },
  });
  const { canUseNativeFolderPicker } = usePathPickerHost();
  const locked = space?.directoryLocked ?? false;
  const request =
    space === null
      ? buildCreateRequest(draft)
      : buildUpdateRequest(space, draft);
  const canSave =
    !pending &&
    draft.name.trim() !== "" &&
    (space === null || Object.keys(request).length > 1);

  function edit(change: Partial<SpaceDraft>) {
    setDraft((current) => ({ ...current, ...change }));
    setError(null);
  }

  async function run(action: () => Promise<unknown>) {
    setPending(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(toFormError(cause, request));
    }
    setPending(false);
  }

  function errorFor(field: ErrorField): string | null {
    return error?.field === field ? error.message : null;
  }

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSave) return;
        void (props.space === null
          ? run(() => props.onSave(buildCreateRequest(draft)))
          : run(() => props.onSave(buildUpdateRequest(props.space, draft))));
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor={ids.name} className="text-xs">
          Name
        </Label>
        <Input
          id={ids.name}
          value={draft.name}
          maxLength={SPACE_NAME_MAX_LENGTH}
          disabled={pending}
          aria-invalid={errorFor("name") !== null}
          aria-describedby={
            errorFor("name") === null ? undefined : ids.nameError
          }
          onChange={(event) => edit({ name: event.target.value })}
        />
        <FieldError id={ids.nameError} message={errorFor("name")} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={ids.brief} className="text-xs">
          Brief
        </Label>
        <Textarea
          id={ids.brief}
          value={draft.brief}
          maxLength={SPACE_BRIEF_MAX_LENGTH}
          disabled={pending}
          className="min-h-20 w-full resize-y text-xs"
          onChange={(event) => edit({ brief: event.target.value })}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={ids.directory} className="text-xs">
          Directory
        </Label>
        <div className="flex items-center gap-2">
          <Input
            id={ids.directory}
            value={draft.directory}
            readOnly={locked}
            disabled={pending}
            aria-invalid={errorFor("directory") !== null}
            aria-describedby={joinIds(
              ids.directoryHelp,
              errorFor("directory") === null ? undefined : ids.directoryError,
            )}
            onChange={(event) => edit({ directory: event.target.value })}
          />
          {!locked && picker.isAvailable && canUseNativeFolderPicker ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending}
              onClick={() => picker.openPicker({ kind: "create" })}
            >
              Browse
            </Button>
          ) : null}
        </div>
        <p id={ids.directoryHelp} className="text-xs text-subtle-foreground">
          {locked ? DIRECTORY_LOCKED_HELP : DIRECTORY_HELP}
        </p>
        <FieldError id={ids.directoryError} message={errorFor("directory")} />
      </div>
      <fieldset
        className="space-y-1.5"
        disabled={pending}
        aria-describedby={joinIds(
          ids.projectsHelp,
          errorFor("projects") === null ? undefined : ids.projectsError,
        )}
      >
        <legend className="text-xs font-medium text-foreground">
          Allowed projects
        </legend>
        {projects.map((project) => {
          const checkboxId = `${ids.projects}-${project.id}`;
          return (
            <div key={project.id} className="flex items-center gap-2">
              <Checkbox
                id={checkboxId}
                checked={draft.projectIds.includes(project.id)}
                onCheckedChange={(checked) =>
                  edit({
                    projectIds:
                      checked === true
                        ? [...draft.projectIds, project.id]
                        : draft.projectIds.filter((id) => id !== project.id),
                  })
                }
              />
              <Label htmlFor={checkboxId} className="text-xs font-normal">
                {project.name}
              </Label>
            </div>
          );
        })}
        <p id={ids.projectsHelp} className="text-xs text-subtle-foreground">
          {PROJECTS_HELP}
        </p>
        <FieldError id={ids.projectsError} message={errorFor("projects")} />
      </fieldset>
      <p className="text-xs text-subtle-foreground">{ROUTING_HELP}</p>
      <FieldError id={ids.formError} message={errorFor("form")} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={!canSave}>
          {pending ? "Saving…" : space === null ? "Create" : "Save"}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={pending}
          onClick={onCancel}
        >
          Cancel
        </Button>
        {props.space === null ? null : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => void run(props.onArchive)}
          >
            Archive
          </Button>
        )}
      </div>
    </form>
  );
}

interface SpaceRowProps {
  space: Space;
  expanded: boolean;
  triggerRef: (element: HTMLButtonElement | null) => void;
  onToggle: () => void;
  children: ReactNode;
}

function SpaceRow({
  space,
  expanded,
  triggerRef,
  onToggle,
  children,
}: SpaceRowProps) {
  const panelId = useId();
  return (
    <li className="py-2.5 first:pt-0 last:pb-0">
      <button
        type="button"
        ref={triggerRef}
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={onToggle}
        className="flex w-full min-w-0 flex-col gap-0.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <span className="truncate text-sm text-foreground">{space.name}</span>
        <span className="truncate text-xs text-subtle-foreground">
          {space.directory}
        </span>
        <span className="text-xs text-subtle-foreground">
          {describeAllowedProjects(space)}
        </span>
      </button>
      <div id={panelId} hidden={!expanded} className="pt-3">
        {expanded ? children : null}
      </div>
    </li>
  );
}

export function SpacesSettings() {
  const navigation = useSidebarNavigation();
  const createSpace = useCreateSpace();
  const updateSpace = useUpdateSpace();
  const [creating, setCreating] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [archivedError, setArchivedError] = useState<string | null>(null);
  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  const newSpaceButton = useRef<HTMLButtonElement | null>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const archivedPanelId = useId();
  const archivedErrorId = useId();

  const spaces = navigation.data?.spaces ?? [];
  const spacesKey =
    navigation.data?.spaces?.map((space) => space.id).join(",") ?? "";
  const projects: ProjectOption[] = (navigation.data?.projects ?? []).map(
    (project) => ({ id: project.id, name: project.name }),
  );
  const active = sortByName(
    spaces.filter((space) => space.archivedAt === null),
  );
  const archived = sortByName(
    spaces.filter((space) => space.archivedAt !== null),
  );

  useEffect(() => {
    if (pendingFocus === null) return;
    const target =
      pendingFocus === ""
        ? newSpaceButton.current
        : (triggers.current.get(pendingFocus) ?? null);
    if (target === null) return;
    target.focus();
    setPendingFocus(null);
  }, [pendingFocus, spacesKey]);

  async function unarchive(space: Space) {
    setArchivedError(null);
    try {
      await updateSpace.mutateAsync({ id: space.id, archived: false });
      setPendingFocus(space.id);
    } catch (cause) {
      setArchivedError(toFormError(cause, null).message);
    }
  }

  return (
    <SettingsSection
      title="Spaces"
      action={
        <Button
          ref={newSpaceButton}
          variant="outline"
          size="sm"
          onClick={() => setCreating(true)}
        >
          New Space
        </Button>
      }
    >
      <div className="space-y-4">
        {creating ? (
          <div className="rounded-md border border-border px-3 py-3">
            <SpaceForm
              space={null}
              projects={projects}
              onCancel={() => setCreating(false)}
              onSave={async (request) => {
                const created = await createSpace.mutateAsync(request);
                setCreating(false);
                setPendingFocus(created.id);
              }}
            />
          </div>
        ) : null}
        {active.length === 0 ? null : (
          <ul className="divide-y divide-border">
            {active.map((space) => (
              <SpaceRow
                key={space.id}
                space={space}
                expanded={expandedId === space.id}
                triggerRef={(element) => {
                  if (element === null) triggers.current.delete(space.id);
                  else triggers.current.set(space.id, element);
                }}
                onToggle={() =>
                  setExpandedId(expandedId === space.id ? null : space.id)
                }
              >
                <SpaceForm
                  space={space}
                  projects={projects}
                  onCancel={() => setExpandedId(null)}
                  onSave={async (request) => {
                    await updateSpace.mutateAsync(request);
                    setExpandedId(null);
                    setPendingFocus(space.id);
                  }}
                  onArchive={async () => {
                    await updateSpace.mutateAsync({
                      id: space.id,
                      archived: true,
                    });
                    setExpandedId(null);
                    setPendingFocus("");
                  }}
                />
              </SpaceRow>
            ))}
          </ul>
        )}
        {archived.length === 0 ? null : (
          <div className="space-y-2">
            <button
              type="button"
              aria-expanded={archivedOpen}
              aria-controls={archivedPanelId}
              onClick={() => setArchivedOpen(!archivedOpen)}
              className="rounded-sm text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {`Archived (${archived.length})`}
            </button>
            <div id={archivedPanelId} hidden={!archivedOpen}>
              {archivedOpen ? (
                <ul className="divide-y divide-border">
                  {archived.map((space) => (
                    <li
                      key={space.id}
                      className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                    >
                      <span className="min-w-0 truncate text-sm text-foreground">
                        {space.name}
                      </span>
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label={`Unarchive ${space.name}`}
                        aria-describedby={
                          archivedError === null ? undefined : archivedErrorId
                        }
                        disabled={updateSpace.isPending}
                        onClick={() => void unarchive(space)}
                      >
                        Unarchive
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : null}
              <FieldError id={archivedErrorId} message={archivedError} />
            </div>
          </div>
        )}
      </div>
    </SettingsSection>
  );
}
