import { useEffect } from "react";
import { atom, useAtom } from "jotai";

const rootComposeSpaceIdAtom = atom<string | null>(null);

export function useRootComposeSpaceId() {
  return useAtom(rootComposeSpaceIdAtom);
}

export function useRootComposeSpaceSelection() {
  const selection = useRootComposeSpaceId();
  const setSpaceId = selection[1];
  useEffect(() => () => setSpaceId(null), [setSpaceId]);
  return selection;
}

export function readThreadCreationSpaceId(state: unknown): string | null {
  if (typeof state !== "object" || state === null || !("placement" in state))
    return null;
  const placement = state.placement;
  if (
    typeof placement !== "object" ||
    placement === null ||
    !("experimental_spaceId" in placement)
  )
    return null;
  const spaceId = placement.experimental_spaceId;
  return typeof spaceId === "string" && spaceId.trim().length > 0
    ? spaceId
    : null;
}
