import { describe, expect, it, vi } from "vitest";
import { collectPluginAppRegistrations } from "./plugin-app-collector.js";

const Row = () => null;
const OtherRow = () => null;

describe("experimental_threadContextCardSection registration", () => {
  it("preserves the optional New Thread component", () => {
    const captured = collectPluginAppRegistrations({
      __bbPluginApp: true,
      setup(app) {
        app.slots.experimental_threadContextCardSection({
          id: "both",
          group: "related",
          component: Row,
          experimental_newThreadComponent: OtherRow,
        });
        app.slots.experimental_threadContextCardSection({
          id: "thread",
          group: "related",
          component: Row,
        });
      },
    });
    expect(captured.threadContextCardSections).toEqual([
      {
        id: "both",
        group: "related",
        component: Row,
        legacyTitle: null,
        experimental_newThreadComponent: OtherRow,
      },
      { id: "thread", group: "related", component: Row, legacyTitle: null },
    ]);
  });

  it("captures a retired title with a warning", () => {
    const onWarning = vi.fn();
    const captured = collectPluginAppRegistrations(
      {
        __bbPluginApp: true,
        setup(app) {
          app.slots.experimental_threadContextCardSection({
            id: "legacy",
            group: "related",
            component: Row,
            // @ts-expect-error Exercise the JavaScript registration boundary;
            // the interface no longer declares the retired field the
            // collector still reads.
            title: "Legacy",
          });
        },
      },
      onWarning,
    );
    expect(captured.threadContextCardSections).toEqual([
      {
        id: "legacy",
        group: "related",
        component: Row,
        legacyTitle: "Legacy",
      },
    ]);
    expect(onWarning).toHaveBeenCalledWith(
      expect.stringMatching(/"title" is retired/),
    );
  });

  it("rejects an invalid New Thread component", () => {
    expect(() =>
      collectPluginAppRegistrations({
        __bbPluginApp: true,
        setup(app) {
          app.slots.experimental_threadContextCardSection({
            id: "bad",
            group: "related",
            component: Row,
            // @ts-expect-error Exercise the JavaScript registration boundary.
            experimental_newThreadComponent: "bad",
          });
        },
      }),
    ).toThrow(/experimental_threadContextCardSection/);
  });
});

describe("experimental_threadHeaderRow registration", () => {
  it("collects rows in registration order with their order", () => {
    const captured = collectPluginAppRegistrations({
      __bbPluginApp: true,
      setup(app) {
        app.slots.experimental_threadHeaderRow({
          id: "tabs",
          order: 2,
          component: Row,
        });
        app.slots.experimental_threadHeaderRow({
          id: "status",
          component: OtherRow,
        });
      },
    });
    expect(captured.threadHeaderRows).toEqual([
      { id: "tabs", order: 2, component: Row },
      { id: "status", component: OtherRow },
    ]);
  });

  it("rejects a duplicate id", () => {
    expect(() =>
      collectPluginAppRegistrations({
        __bbPluginApp: true,
        setup(app) {
          app.slots.experimental_threadHeaderRow({
            id: "tabs",
            component: Row,
          });
          app.slots.experimental_threadHeaderRow({
            id: "tabs",
            component: OtherRow,
          });
        },
      }),
    ).toThrow(/slots\.experimental_threadHeaderRow.*duplicate/i);
  });

  it("rejects an invalid id, order or component", () => {
    const register = (registration: unknown) => () =>
      collectPluginAppRegistrations({
        __bbPluginApp: true,
        setup(app) {
          app.slots.experimental_threadHeaderRow(
            // @ts-expect-error Exercise the JavaScript registration boundary.
            registration,
          );
        },
      });
    expect(register({ id: "bad id", component: Row })).toThrow(
      /experimental_threadHeaderRow/,
    );
    expect(register({ id: "tabs", order: "1", component: Row })).toThrow(
      /experimental_threadHeaderRow/,
    );
    expect(register({ id: "tabs", component: "Row" })).toThrow(
      /experimental_threadHeaderRow/,
    );
  });
});
