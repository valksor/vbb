import { useMemo, useState, type ReactNode } from "react";
import type { JsonValue } from "@bb/domain";
import type { Space, SystemEnvironmentProvider } from "@bb/server-contract";
import { Button } from "@bb/shared-ui/button";
import {
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
} from "@bb/shared-ui/command";
import { Icon } from "@bb/shared-ui/icon";
import { cn } from "@bb/shared-ui/lib/utils";
import {
  OPTION_BASE_CLASS_NAME,
  OPTION_INTERACTIVE_CLASS_NAME,
  OPTION_MUTED_CLASS_NAME,
  OPTION_TRIGGER_CONTENT_CLASS_NAME,
} from "@bb/shared-ui/option-display";
import { Popover, PopoverContent, PopoverTrigger } from "@bb/shared-ui/popover";
import { encodeProviderValue } from "@/components/pickers/environment-picker-value";

export const SPACE_WORKSPACE_ENVIRONMENT_PROVIDER_ID = "space-workspace";

const NO_SPACE_LABEL = "No Space";
const SPACE_PICKER_ITEM_CLASS_NAME =
  "py-[0.3125rem] text-xs max-md:pointer-coarse:py-2";

export interface NewThreadSpaceProps {
  value: string | null;
  onChange: (spaceId: string | null) => void;
}

export function sortSpacesByName(spaces: readonly Space[]): readonly Space[] {
  return [...spaces].sort(
    (left, right) =>
      left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
  );
}

export function filterSpaceEnvironmentProviders(
  providers: readonly SystemEnvironmentProvider[] | undefined,
  environmentForced: boolean,
): readonly SystemEnvironmentProvider[] | undefined {
  if (providers === undefined || environmentForced) return providers;
  return providers.filter(
    (provider) => provider.id !== SPACE_WORKSPACE_ENVIRONMENT_PROVIDER_ID,
  );
}

export function applySpaceEnvironmentValue(
  environmentValue: string,
  environmentForced: boolean,
): string {
  if (!environmentForced || environmentValue === "") return environmentValue;
  return encodeProviderValue(SPACE_WORKSPACE_ENVIRONMENT_PROVIDER_ID);
}

interface SpaceSelectorProps {
  spaces: readonly Space[];
  value: string | null;
  onChange: (spaceId: string | null) => void;
}

export function SpaceSelector({ spaces, value, onChange }: SpaceSelectorProps) {
  const [open, setOpen] = useState(false);
  const selected = value === null ? null : spaces.find((s) => s.id === value);
  const label = selected?.name ?? NO_SPACE_LABEL;
  const select = (spaceId: string | null) => {
    onChange(spaceId);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`Space: ${label}`}
          data-promptbox-space-control=""
          data-promptbox-shrinkable-control=""
          className={cn(
            OPTION_BASE_CLASS_NAME,
            "max-w-40 shrink-0",
            OPTION_INTERACTIVE_CLASS_NAME,
            OPTION_MUTED_CLASS_NAME,
          )}
        >
          <span className={OPTION_TRIGGER_CONTENT_CLASS_NAME}>
            <Icon name="Layers" className="size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 truncate">{label}</span>
          </span>
          <Icon
            name="ChevronDown"
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Space"
        mobileTitle="Space"
        className="flex max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-0.5rem))] w-52 flex-col overflow-hidden p-0 max-md:min-h-0 max-md:flex-1"
      >
        <Command label="Space" shouldFilter={false} className="min-h-0">
          <CommandList className="min-h-0 overflow-y-auto overscroll-contain">
            <CommandGroup heading="Space">
              <CommandItem
                value="no-space"
                aria-current={selected ? undefined : "true"}
                onSelect={() => select(null)}
                className={SPACE_PICKER_ITEM_CLASS_NAME}
              >
                <Icon
                  name="FolderMinus"
                  className="size-4 text-muted-foreground"
                  aria-hidden
                />
                <span className="min-w-0 flex-1 truncate">{NO_SPACE_LABEL}</span>
                <Icon
                  name="Check"
                  className={cn("ml-auto size-4", selected ? "opacity-0" : "")}
                  aria-hidden
                />
              </CommandItem>
              {spaces.map((space) => (
                <CommandItem
                  key={space.id}
                  value={space.id}
                  keywords={[space.name]}
                  aria-current={space.id === selected?.id ? "true" : undefined}
                  onSelect={() => select(space.id)}
                  className={SPACE_PICKER_ITEM_CLASS_NAME}
                >
                  <Icon
                    name="Layers"
                    className="size-4 text-muted-foreground"
                    aria-hidden
                  />
                  <span className="min-w-0 flex-1 truncate">{space.name}</span>
                  <Icon
                    name="Check"
                    className={cn(
                      "ml-auto size-4",
                      space.id === selected?.id ? "opacity-100" : "opacity-0",
                    )}
                    aria-hidden
                  />
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

interface UseNewThreadSpaceArgs {
  space: NewThreadSpaceProps | undefined;
  spaces: readonly Space[] | undefined;
  isProjectless: boolean;
  registeredProviders: readonly SystemEnvironmentProvider[] | undefined;
}

export interface NewThreadSpaceState {
  spaceId: string | undefined;
  control: ReactNode;
  environmentForced: boolean;
  providerInputs: JsonValue | null;
}

export function useNewThreadSpace({
  space,
  spaces,
  isProjectless,
  registeredProviders,
}: UseNewThreadSpaceArgs): NewThreadSpaceState {
  const sortedSpaces = useMemo(
    () =>
      sortSpacesByName(
        (spaces ?? []).filter((candidate) => candidate.archivedAt === null),
      ),
    [spaces],
  );
  const spaceId =
    space === undefined || space.value === null
      ? undefined
      : sortedSpaces.find((candidate) => candidate.id === space.value)?.id;
  const environmentForced =
    isProjectless &&
    spaceId !== undefined &&
    (registeredProviders?.some(
      (provider) =>
        provider.id === SPACE_WORKSPACE_ENVIRONMENT_PROVIDER_ID &&
        provider.requires.projectless,
    ) ??
      false);
  const providerInputs = useMemo<JsonValue | null>(
    () => (environmentForced && spaceId !== undefined ? { spaceId } : null),
    [environmentForced, spaceId],
  );
  const onChange = space?.onChange;
  const control = useMemo(
    () =>
      onChange === undefined || sortedSpaces.length === 0 ? null : (
        <SpaceSelector
          spaces={sortedSpaces}
          value={spaceId ?? null}
          onChange={onChange}
        />
      ),
    [onChange, sortedSpaces, spaceId],
  );
  return { spaceId, control, environmentForced, providerInputs };
}
