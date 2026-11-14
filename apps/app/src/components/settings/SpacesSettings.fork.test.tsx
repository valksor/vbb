// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BbHttpError } from "@bb/sdk/browser";
import type { Space } from "@bb/server-contract";
import { sidebarNavigationQueryKey } from "@/hooks/queries/query-keys";
import {
  makeProjectWithThreadsResponse,
  makeSidebarBootstrapResponse,
} from "@/test/fixtures/projects";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { SpacesSettings } from "./SpacesSettings.fork";

const mocks = vi.hoisted(() => ({
  navigation: null as unknown,
  create: vi.fn(),
  update: vi.fn(),
  pickerAvailable: true,
  nativePicker: true,
  openPicker: vi.fn(),
  pickerSubmit: null as null | ((params: Record<string, unknown>) => void),
}));

vi.mock("@/hooks/queries/sidebar-navigation-query", () => ({
  useSidebarNavigation: () => ({ data: mocks.navigation }),
}));

vi.mock("@/lib/sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sdk")>()),
  sdk: {
    experimental_spaces: { create: mocks.create, update: mocks.update },
  },
}));

vi.mock("@/hooks/useLocalPathPicker", () => ({
  useLocalPathPicker: (options: {
    submit: (params: Record<string, unknown>) => void;
  }) => {
    mocks.pickerSubmit = options.submit;
    return {
      isAvailable: mocks.pickerAvailable,
      openPicker: mocks.openPicker,
    };
  },
  usePathPickerHost: () => ({ canUseNativeFolderPicker: mocks.nativePicker }),
}));

function makeSpace(
  overrides: Partial<Space> & Pick<Space, "id" | "name">,
): Space {
  return {
    brief: "",
    briefUpdatedBy: null,
    directory: `/data/spaces/${overrides.id}`,
    directoryRoot: null,
    directoryLocked: false,
    projectIds: [],
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const ALPHA = makeSpace({ id: "spc_alpha", name: "Alpha", brief: "Alpha brief" });
const BETA = makeSpace({
  id: "spc_beta",
  name: "Beta",
  directory: "/work/.bb/spaces/spc_beta",
  directoryRoot: "/work",
  directoryLocked: true,
  projectIds: ["proj_1"],
});
const GAMMA = makeSpace({
  id: "spc_gamma",
  name: "Gamma",
  directory: "/g/.bb/spaces/spc_gamma",
  directoryRoot: "/g",
});
const OLD = makeSpace({ id: "spc_old", name: "Old", archivedAt: 9 });

function setSpaces(spaces: Space[]) {
  mocks.navigation = makeSidebarBootstrapResponse({
    spaces,
    projects: [
      makeProjectWithThreadsResponse({ id: "proj_1", name: "Aerones" }),
      makeProjectWithThreadsResponse({ id: "proj_2", name: "Home" }),
    ],
  });
}

function renderSettings() {
  const harness = createQueryClientTestHarness();
  const invalidate = vi.spyOn(harness.queryClient, "invalidateQueries");
  const view = render(<SpacesSettings />, { wrapper: harness.wrapper });
  return { ...view, invalidate };
}

function rowTrigger(name: string): HTMLElement {
  return screen.getByRole("button", { name: new RegExp(`^${name}\\b`) });
}

function expandRow(name: string): HTMLElement {
  const trigger = rowTrigger(name);
  fireEvent.click(trigger);
  const panel = document.getElementById(
    trigger.getAttribute("aria-controls") ?? "",
  );
  if (panel === null) throw new Error("expanded panel missing");
  return panel;
}

function type(label: string, value: string, scope: HTMLElement | Document) {
  fireEvent.change(within(scope as HTMLElement).getByLabelText(label), {
    target: { value },
  });
}

function httpError(status: number, code: string, message: string) {
  return new BbHttpError({ status, code, message, body: null });
}

beforeEach(() => {
  mocks.create.mockReset();
  mocks.update.mockReset();
  mocks.openPicker.mockReset();
  mocks.pickerSubmit = null;
  mocks.pickerAvailable = true;
  mocks.nativePicker = true;
  mocks.create.mockResolvedValue(makeSpace({ id: "spc_new", name: "New" }));
  mocks.update.mockResolvedValue(ALPHA);
  setSpaces([BETA, ALPHA, GAMMA, OLD]);
});

afterEach(() => {
  cleanup();
});

describe("Spaces list", () => {
  it("lists active Spaces by name with directory and allowed projects", () => {
    renderSettings();
    const names = screen
      .getAllByRole("button", { expanded: false })
      .map((button) => button.textContent ?? "");
    expect(names[0]).toContain("Alpha");
    expect(names[1]).toContain("Beta");
    expect(names[2]).toContain("Gamma");
    expect(rowTrigger("Alpha").textContent).toContain("/data/spaces/spc_alpha");
    expect(rowTrigger("Alpha").textContent).toContain(
      "Any project, routing off",
    );
    expect(rowTrigger("Beta").textContent).toContain("1 allowed project");
    expect(rowTrigger("Beta").textContent).not.toContain("routing off");
    expect(screen.queryByText("Old")).toBeNull();
  });

  it("keeps archived Spaces in a collapsed group", () => {
    renderSettings();
    const toggle = screen.getByRole("button", { name: "Archived (1)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Old")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Old")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unarchive Old" })).toBeTruthy();
  });

  it("shows no archived group without archived Spaces", () => {
    setSpaces([ALPHA]);
    renderSettings();
    expect(screen.queryByRole("button", { name: /^Archived/ })).toBeNull();
  });

  it("expands a row through a button that controls the editor", () => {
    renderSettings();
    const trigger = rowTrigger("Alpha");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    const panel = expandRow("Alpha");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(within(panel).getByLabelText("Name")).toHaveProperty(
      "value",
      "Alpha",
    );
    expect(within(panel).getByLabelText("Brief")).toHaveProperty(
      "value",
      "Alpha brief",
    );
  });

  it("offers no Delete control", () => {
    renderSettings();
    expandRow("Alpha");
    fireEvent.click(screen.getByRole("button", { name: "New Space" }));
    fireEvent.click(screen.getByRole("button", { name: "Archived (1)" }));
    expect(screen.queryByRole("button", { name: /delete/i })).toBeNull();
    expect(screen.queryByText(/delete/i)).toBeNull();
  });
});

describe("Space directory", () => {
  it("keeps the directory editable for an unlocked Space", () => {
    renderSettings();
    const panel = expandRow("Gamma");
    const input = within(panel).getByLabelText("Directory");
    expect(input).toHaveProperty("readOnly", false);
    expect(input).toHaveProperty("value", "/g");
    expect(within(panel).getByText(/Directory on the bb server's machine/)).toBeTruthy();
    expect(within(panel).queryByText(/Already used by this Space's threads/)).toBeNull();
  });

  it("makes the directory read-only with the lock text for a locked Space", () => {
    renderSettings();
    const panel = expandRow("Beta");
    const input = within(panel).getByLabelText("Directory");
    expect(input).toHaveProperty("readOnly", true);
    expect(input).toHaveProperty("value", "/work");
    const lock = within(panel).getByText(
      "Already used by this Space's threads. Create a new Space to use another directory.",
    );
    expect(input.getAttribute("aria-describedby")).toContain(lock.id);
    expect(within(panel).queryByRole("button", { name: "Browse" })).toBeNull();
  });

  it("offers Browse only when the path picker is available", () => {
    mocks.pickerAvailable = false;
    const first = renderSettings();
    expect(
      within(expandRow("Gamma")).queryByRole("button", { name: "Browse" }),
    ).toBeNull();
    first.unmount();

    mocks.pickerAvailable = true;
    renderSettings();
    expect(
      within(expandRow("Gamma")).getByRole("button", { name: "Browse" }),
    ).toBeTruthy();
  });

  it("offers no Browse without a native folder picker", () => {
    mocks.nativePicker = false;
    renderSettings();
    expect(
      within(expandRow("Gamma")).queryByRole("button", { name: "Browse" }),
    ).toBeNull();
  });

  it("fills the directory field with the picked path", () => {
    mocks.openPicker.mockImplementation((target: unknown) => {
      mocks.pickerSubmit?.({
        path: "/picked",
        hostId: "host_1",
        target,
        closeDialog: vi.fn(),
      });
    });
    renderSettings();
    const panel = expandRow("Gamma");
    fireEvent.click(within(panel).getByRole("button", { name: "Browse" }));
    expect(within(panel).getByLabelText("Directory")).toHaveProperty(
      "value",
      "/picked",
    );
  });
});

describe("Create a Space", () => {
  function openForm(): HTMLElement {
    fireEvent.click(screen.getByRole("button", { name: "New Space" }));
    return screen.getByRole("button", { name: "Create" }).closest("form")!;
  }

  it("opens an inline form without Archive", () => {
    renderSettings();
    const form = openForm();
    expect(within(form).queryByRole("button", { name: "Archive" })).toBeNull();
    expect(within(form).getByRole("group", { name: "Allowed projects" })).toBeTruthy();
    expect(within(form).getByLabelText("Directory")).toHaveProperty(
      "readOnly",
      false,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("needs a name", () => {
    renderSettings();
    const form = openForm();
    expect(within(form).getByRole("button", { name: "Create" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("sends only the filled fields", async () => {
    renderSettings();
    const form = openForm();
    type("Name", "  Delta  ", form);
    fireEvent.click(within(form).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    expect(mocks.create).toHaveBeenCalledWith({ name: "Delta" });
  });

  it("sends brief, directory and projects when filled", async () => {
    renderSettings();
    const form = openForm();
    type("Name", "Delta", form);
    type("Brief", "About it", form);
    type("Directory", " ~/work ", form);
    fireEvent.click(within(form).getByRole("checkbox", { name: "Aerones" }));
    fireEvent.click(within(form).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    expect(mocks.create).toHaveBeenCalledWith({
      name: "Delta",
      brief: "About it",
      directoryRoot: "~/work",
      projectIds: ["proj_1"],
    });
  });

  it("offers each non-personal project as an unchecked choice", () => {
    renderSettings();
    const form = openForm();
    const group = within(form).getByRole("group", { name: "Allowed projects" });
    expect(
      within(group)
        .getAllByRole("checkbox")
        .map((box) => box.getAttribute("aria-checked")),
    ).toEqual(["false", "false"]);
    expect(within(group).getByLabelText("Aerones")).toBeTruthy();
    expect(within(group).getByLabelText("Home")).toBeTruthy();
    expect(within(group).queryByLabelText("Personal")).toBeNull();
  });

  it("refreshes the navigation and focuses the new row", async () => {
    mocks.create.mockImplementation(async () => {
      const created = makeSpace({ id: "spc_new", name: "Delta" });
      setSpaces([BETA, ALPHA, GAMMA, OLD, created]);
      return created;
    });
    const { invalidate } = renderSettings();
    const form = openForm();
    type("Name", "Delta", form);
    fireEvent.click(within(form).getByRole("button", { name: "Create" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(rowTrigger("Delta"));
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: sidebarNavigationQueryKey(),
    });
    expect(screen.queryByRole("button", { name: "Create" })).toBeNull();
  });

  it("closes the form on Cancel without sending", () => {
    renderSettings();
    const form = openForm();
    fireEvent.click(within(form).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Create" })).toBeNull();
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe("Edit a Space", () => {
  it("disables Save until something changes", () => {
    renderSettings();
    const panel = expandRow("Alpha");
    const save = within(panel).getByRole("button", { name: "Save" });
    expect(save).toHaveProperty("disabled", true);
    type("Name", "Alpha 2", panel);
    expect(save).toHaveProperty("disabled", false);
  });

  it("sends only the changed name", async () => {
    renderSettings();
    const panel = expandRow("Alpha");
    type("Name", "Alpha 2", panel);
    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.update).toHaveBeenCalledWith({
      id: "spc_alpha",
      name: "Alpha 2",
    });
  });

  it("sends the directory root only when it changed", async () => {
    renderSettings();
    const panel = expandRow("Gamma");
    type("Directory", "/h", panel);
    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.update).toHaveBeenCalledWith({
      id: "spc_gamma",
      directoryRoot: "/h",
    });
  });

  it("sends null when the root is cleared", async () => {
    renderSettings();
    const panel = expandRow("Gamma");
    type("Directory", "", panel);
    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.update).toHaveBeenCalledWith({
      id: "spc_gamma",
      directoryRoot: null,
    });
  });

  it("sends an empty root as no change when none was set", async () => {
    renderSettings();
    const panel = expandRow("Alpha");
    type("Directory", "", panel);
    type("Brief", "New brief", panel);
    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.update).toHaveBeenCalledWith({
      id: "spc_alpha",
      brief: "New brief",
    });
  });

  it("sends the project list only when the selection changed", async () => {
    renderSettings();
    const panel = expandRow("Beta");
    expect(
      within(panel)
        .getByRole("checkbox", { name: "Aerones" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(within(panel).getByRole("checkbox", { name: "Home" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.update).toHaveBeenCalledWith({
      id: "spc_beta",
      projectIds: ["proj_1", "proj_2"],
    });
  });

  it("never sends the directory of a locked Space", async () => {
    renderSettings();
    const panel = expandRow("Beta");
    type("Name", "Beta 2", panel);
    type("Directory", "/other", panel);
    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.update).toHaveBeenCalledWith({
      id: "spc_beta",
      name: "Beta 2",
    });
  });
});

describe("Archive and Unarchive", () => {
  it("archives the Space and focuses New Space", async () => {
    mocks.update.mockImplementation(async () => {
      setSpaces([BETA, GAMMA, { ...ALPHA, archivedAt: 5 }, OLD]);
      return ALPHA;
    });
    const { invalidate } = renderSettings();
    const panel = expandRow("Alpha");
    fireEvent.click(within(panel).getByRole("button", { name: "Archive" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "New Space" }),
      );
    });
    expect(mocks.update).toHaveBeenCalledWith({
      id: "spc_alpha",
      archived: true,
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: sidebarNavigationQueryKey(),
    });
    expect(screen.getByRole("button", { name: "Archived (2)" })).toBeTruthy();
  });

  it("unarchives the Space and focuses its restored row", async () => {
    mocks.update.mockImplementation(async () => {
      setSpaces([BETA, ALPHA, GAMMA, { ...OLD, archivedAt: null }]);
      return OLD;
    });
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "Archived (1)" }));
    fireEvent.click(screen.getByRole("button", { name: "Unarchive Old" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(rowTrigger("Old"));
    });
    expect(mocks.update).toHaveBeenCalledWith({
      id: "spc_old",
      archived: false,
    });
  });

  it("shows a failed Unarchive next to the archived list", async () => {
    mocks.update.mockRejectedValue(
      httpError(400, "space_archived", "Space is archived"),
    );
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "Archived (1)" }));
    fireEvent.click(screen.getByRole("button", { name: "Unarchive Old" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Space is archived");
    expect(
      screen
        .getByRole("button", { name: "Unarchive Old" })
        .getAttribute("aria-describedby"),
    ).toBe(alert.id);
  });
});

describe("Server errors", () => {
  async function saveWithError(
    name: string,
    error: unknown,
    edit: (panel: HTMLElement) => void,
  ): Promise<HTMLElement> {
    mocks.update.mockRejectedValue(error);
    renderSettings();
    const panel = expandRow(name);
    edit(panel);
    fireEvent.click(within(panel).getByRole("button", { name: "Save" }));
    await within(panel).findByRole("alert");
    return panel;
  }

  it("shows a name conflict under the Name field", async () => {
    const panel = await saveWithError(
      "Alpha",
      httpError(409, "space_name_conflict", "Space name already exists"),
      (current) => type("Name", "Gamma", current),
    );
    const alert = within(panel).getByRole("alert");
    expect(alert.textContent).toBe("Space name already exists");
    const name = within(panel).getByLabelText("Name");
    expect(name.getAttribute("aria-describedby")).toBe(alert.id);
    expect(name.getAttribute("aria-invalid")).toBe("true");
  });

  it("shows a directory in use under the Directory field", async () => {
    const message =
      "This Space's directory is in use by its threads and cannot change.";
    const panel = await saveWithError(
      "Gamma",
      httpError(409, "space_directory_in_use", message),
      (current) => type("Directory", "/x", current),
    );
    const alert = within(panel).getByRole("alert");
    expect(alert.textContent).toBe(message);
    expect(
      within(panel).getByLabelText("Directory").getAttribute("aria-describedby"),
    ).toContain(alert.id);
  });

  it("shows a directory validation failure under the Directory field", async () => {
    const panel = await saveWithError(
      "Gamma",
      httpError(400, "invalid_request", "Directory is inside a git work tree"),
      (current) => type("Directory", "/repo", current),
    );
    const alert = within(panel).getByRole("alert");
    expect(alert.textContent).toBe("Directory is inside a git work tree");
    expect(
      within(panel).getByLabelText("Directory").getAttribute("aria-describedby"),
    ).toContain(alert.id);
  });

  it("shows a refused project under the Allowed projects group", async () => {
    const message = "Project proj_2 is not allowed";
    const panel = await saveWithError(
      "Alpha",
      httpError(400, "invalid_request", message),
      (current) =>
        fireEvent.click(within(current).getByRole("checkbox", { name: "Home" })),
    );
    const alert = within(panel).getByRole("alert");
    expect(alert.textContent).toBe(message);
    expect(
      within(panel)
        .getByRole("group", { name: "Allowed projects" })
        .getAttribute("aria-describedby"),
    ).toContain(alert.id);
  });

  it("shows an error without a field under the form", async () => {
    const panel = await saveWithError(
      "Alpha",
      httpError(400, "space_archived", "Space is archived"),
      (current) => type("Name", "Alpha 2", current),
    );
    const alert = within(panel).getByRole("alert");
    expect(alert.textContent).toBe("Space is archived");
    expect(within(panel).getByLabelText("Name").getAttribute("aria-describedby")).toBeNull();
    expect(
      within(panel).getByLabelText("Directory").getAttribute("aria-describedby"),
    ).not.toContain(alert.id);
  });

  it("clears the error when the field is edited", async () => {
    const panel = await saveWithError(
      "Alpha",
      httpError(409, "space_name_conflict", "Space name already exists"),
      (current) => type("Name", "Gamma", current),
    );
    type("Name", "Gamma 2", panel);
    expect(within(panel).queryByRole("alert")).toBeNull();
  });
});
