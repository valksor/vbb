import { describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";

const openExternal = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  app: { name: "vbb" },
  Menu: { sendActionToFirstResponder: vi.fn() },
  shell: { openExternal },
}));

import {
  buildApplicationMenuTemplate,
  type InstallApplicationMenuArgs,
} from "../src/menu.js";

function menuArgs(): InstallApplicationMenuArgs {
  return {
    hasPendingPluginRequest: false,
    reviewPendingPluginRequest: () => {},
    dismissPendingPluginRequest: () => {},
    accelerators: {
      closeWindowOrSideTab: undefined,
      createNewWindow: undefined,
      forceReloadWindow: undefined,
      openNewTab: undefined,
      openNewThread: undefined,
      openSettings: undefined,
      reloadWindow: undefined,
      reopenClosedTab: undefined,
    },
    addServer: () => {},
    closeWindowOrSideTab: () => {},
    connectServersSkipReason: null,
    createNewWindow: () => {},
    isMac: false,
    openAbout: () => {},
    openLocalLogs: () => {},
    openNewTab: () => {},
    openNewThread: () => {},
    openSettings: () => {},
    reloadWindow: () => {},
    reopenClosedTab: () => {},
    selectServer: () => {},
    servers: [],
    setServerUrl: () => {},
    showBuiltinServer: true,
    signInToConnect: () => {},
    toggleBuiltinServer: () => {},
    zoomFocusedPage: () => {},
  };
}

function findItem(
  items: MenuItemConstructorOptions[],
  label: string,
): MenuItemConstructorOptions | undefined {
  for (const item of items) {
    if (item.label === label) {
      return item;
    }
    if (Array.isArray(item.submenu)) {
      const nested = findItem(item.submenu, label);
      if (nested !== undefined) {
        return nested;
      }
    }
  }
  return undefined;
}

describe("application menu links", () => {
  it("opens the vbb license and the vbb uninstall steps, not bb's", () => {
    const template = buildApplicationMenuTemplate(menuArgs());

    const license = findItem(template, "View License");
    const uninstall = findItem(template, "How to Uninstall vbb");

    license?.click?.({} as never, undefined, {} as never);
    uninstall?.click?.({} as never, undefined, {} as never);

    expect(openExternal.mock.calls).toEqual([
      ["https://github.com/valksor/vbb/blob/master/LICENSE"],
      ["https://github.com/valksor/vbb#uninstall-vbb"],
    ]);
    expect(findItem(template, "How to Uninstall bb")).toBeUndefined();
  });
});
