// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Provider } from "jotai";
import { useEffect, type ReactNode } from "react";
import { MemoryRouter, useLocation, type Location } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { PluginContext } from "@/components/plugin/plugin-context";
import { useBbNavigate } from "./plugin-navigation-hooks";
import { readThreadCreationPlacement } from "./thread-creation-placement";
import { readThreadCreationSpaceId } from "./root-compose-space.fork";

const locations: Location[] = [];

function LocationProbe() {
  const location = useLocation();
  useEffect(() => {
    locations.push(location);
  });
  return null;
}

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient();
  return (
    <QueryClientProvider client={queryClient}>
      <Provider>
        <MemoryRouter initialEntries={["/plugins/p"]}>
          <PluginContext.Provider value="plugin-a">
            {children}
          </PluginContext.Provider>
          <LocationProbe />
        </MemoryRouter>
      </Provider>
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  locations.length = 0;
});

describe("useBbNavigate toCompose Space placement", () => {
  it("carries experimental_spaceId in the placement location state", () => {
    const { result } = renderHook(() => useBbNavigate(), { wrapper });
    act(() =>
      result.current.toCompose({
        placement: {
          sectionId: null,
          pinned: false,
          experimental_spaceId: "spc_aaaaaaaaaa",
        },
      }),
    );
    const state = locations.at(-1)?.state;
    expect(locations.at(-1)?.pathname).toBe("/");
    expect(readThreadCreationSpaceId(state)).toBe("spc_aaaaaaaaaa");
    expect(readThreadCreationPlacement(state)).toEqual({
      sectionId: null,
      pinned: false,
    });
  });

  it("leaves the Space unset when the placement has none", () => {
    const { result } = renderHook(() => useBbNavigate(), { wrapper });
    act(() =>
      result.current.toCompose({ placement: { sectionId: "s", pinned: true } }),
    );
    expect(readThreadCreationSpaceId(locations.at(-1)?.state)).toBeNull();
  });
});

describe("readThreadCreationSpaceId", () => {
  it.each([
    [null],
    [undefined],
    ["spc_aaaaaaaaaa"],
    [{}],
    [{ placement: null }],
    [{ placement: {} }],
    [{ placement: { experimental_spaceId: null } }],
    [{ placement: { experimental_spaceId: "" } }],
    [{ placement: { experimental_spaceId: "   " } }],
    [{ placement: { experimental_spaceId: 7 } }],
  ])("returns null for %j", (state) => {
    expect(readThreadCreationSpaceId(state)).toBeNull();
  });

  it("returns the id of a valid placement", () => {
    expect(
      readThreadCreationSpaceId({
        placement: {
          sectionId: null,
          pinned: false,
          experimental_spaceId: "spc_aaaaaaaaaa",
        },
      }),
    ).toBe("spc_aaaaaaaaaa");
  });
});
