// @vitest-environment jsdom

import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ComposerQuickReply } from "@bb/domain";
import { Provider as JotaiProvider, createStore } from "jotai";
import { afterEach, describe, expect, it } from "vitest";
import { quickRepliesAtom } from "@/components/promptbox/banner/quick-replies-preference";
import { QuickRepliesSetting } from "./QuickRepliesSetting";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

function asReplies(texts: readonly string[]): ComposerQuickReply[] {
  return texts.map((text) => ({ text }));
}

function savedTexts(store: ReturnType<typeof createStore>): string[] {
  return store.get(quickRepliesAtom).map((reply) => reply.text);
}

function renderSetting(replies: readonly (string | ComposerQuickReply)[] = []) {
  const store = createStore();
  store.set(
    quickRepliesAtom,
    replies.map((reply) =>
      typeof reply === "string" ? { text: reply } : reply,
    ),
  );
  render(
    <JotaiProvider store={store}>
      <QuickRepliesSetting />
    </JotaiProvider>,
  );
  return store;
}

describe("QuickRepliesSetting", () => {
  it("refreshes every row when an unfocused remote update arrives", async () => {
    const store = renderSetting();

    act(() => {
      store.set(quickRepliesAtom, asReplies(["remote one", "remote two"]));
    });

    await waitFor(() => {
      expect(
        (screen.getByLabelText("Quick reply 1") as HTMLTextAreaElement).value,
      ).toBe("remote one");
      expect(
        (screen.getByLabelText("Quick reply 2") as HTMLTextAreaElement).value,
      ).toBe("remote two");
    });
  });

  it("keeps the latest remote rows when an untouched focused row blurs", async () => {
    const store = renderSetting(["draft"]);
    const row = screen.getByLabelText("Quick reply 1");

    fireEvent.focus(row);
    act(() => {
      store.set(quickRepliesAtom, asReplies(["remote one", "remote two"]));
    });
    fireEvent.blur(row);

    await waitFor(() => {
      expect(savedTexts(store)).toStrictEqual(["remote one", "remote two"]);
      expect(
        (screen.getByLabelText("Quick reply 1") as HTMLTextAreaElement).value,
      ).toBe("remote one");
      expect(
        (screen.getByLabelText("Quick reply 2") as HTMLTextAreaElement).value,
      ).toBe("remote two");
    });
  });

  it("keeps the latest remote rows when a focused edit is reverted before blur", async () => {
    const store = renderSetting(["draft"]);
    const row = screen.getByLabelText("Quick reply 1");

    fireEvent.focus(row);
    fireEvent.change(row, { target: { value: "local change" } });
    fireEvent.change(row, { target: { value: "draft" } });
    act(() => {
      store.set(quickRepliesAtom, asReplies(["remote one", "remote two"]));
    });
    fireEvent.blur(row);

    await waitFor(() => {
      expect(savedTexts(store)).toStrictEqual(["remote one", "remote two"]);
      expect(
        (screen.getByLabelText("Quick reply 1") as HTMLTextAreaElement).value,
      ).toBe("remote one");
      expect(
        (screen.getByLabelText("Quick reply 2") as HTMLTextAreaElement).value,
      ).toBe("remote two");
    });
  });

  it("commits a dirty edit when its row blurs", async () => {
    const store = renderSetting(["before"]);
    const row = screen.getByLabelText("Quick reply 1");

    fireEvent.focus(row);
    fireEvent.change(row, { target: { value: " after " } });
    fireEvent.blur(row);

    await waitFor(() => {
      expect(savedTexts(store)).toStrictEqual(["after"]);
    });
  });

  it("keeps a dirty draft visible when the saved list changes during focus", async () => {
    const store = renderSetting(["A"]);
    const row = screen.getByLabelText("Quick reply 1");

    fireEvent.focus(row);
    fireEvent.change(row, { target: { value: "local A" } });
    act(() => {
      store.set(quickRepliesAtom, asReplies(["A", "remote B"]));
    });
    fireEvent.blur(row);

    await waitFor(() => {
      expect(savedTexts(store)).toStrictEqual(["A", "remote B"]);
      expect(
        (screen.getByLabelText("Quick reply 1") as HTMLTextAreaElement).value,
      ).toBe("local A");
      expect(screen.getByRole("alert").textContent).toContain(
        "Quick replies changed in another window. Reload saved replies before saving your edits.",
      );
    });

    act(() => {
      store.set(quickRepliesAtom, asReplies(["A", "remote B", "remote C"]));
    });

    await waitFor(() => {
      expect(savedTexts(store)).toStrictEqual(["A", "remote B", "remote C"]);
      expect(
        (screen.getByLabelText("Quick reply 1") as HTMLTextAreaElement).value,
      ).toBe("local A");
      expect(screen.getByRole("alert")).not.toBeNull();
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Reload saved replies" }),
    );

    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
      expect(
        (screen.getByLabelText("Quick reply 1") as HTMLTextAreaElement).value,
      ).toBe("A");
      expect(
        (screen.getByLabelText("Quick reply 2") as HTMLTextAreaElement).value,
      ).toBe("remote B");
      expect(
        (screen.getByLabelText("Quick reply 3") as HTMLTextAreaElement).value,
      ).toBe("remote C");
    });

    const reloadedRow = screen.getByLabelText("Quick reply 1");
    fireEvent.focus(reloadedRow);
    fireEvent.change(reloadedRow, { target: { value: "after reload" } });
    fireEvent.blur(reloadedRow);

    await waitFor(() => {
      expect(savedTexts(store)).toStrictEqual([
        "after reload",
        "remote B",
        "remote C",
      ]);
    });
  });

  it.each([
    ["Cmd", { metaKey: true }],
    ["Ctrl", { ctrlKey: true }],
  ])("commits a dirty row on %s+Enter", async (_key, modifier) => {
    const store = renderSetting();
    let writeCount = 0;
    const unsubscribe = store.sub(quickRepliesAtom, () => {
      writeCount += 1;
    });

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const row = screen.getByLabelText("Quick reply 1");
    fireEvent.focus(row);
    fireEvent.change(row, { target: { value: "send now" } });
    fireEvent.keyDown(row, { key: "Enter", ...modifier });

    await waitFor(() => {
      expect(savedTexts(store)).toStrictEqual(["send now"]);
    });
    fireEvent.blur(row);
    expect(writeCount).toBe(1);
    unsubscribe();
  });

  it("keeps ordinary Enter as multiline text without committing", async () => {
    const store = renderSetting();

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const row = screen.getByLabelText("Quick reply 1");
    fireEvent.focus(row);
    const enter = createEvent.keyDown(row, {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    fireEvent(row, enter);
    fireEvent.change(row, { target: { value: "first line\nsecond line" } });

    expect(enter.defaultPrevented).toBe(false);
    expect((row as HTMLTextAreaElement).value).toBe("first line\nsecond line");
    expect(savedTexts(store)).toStrictEqual([]);
  });

  it("persists an empty list when the last row is removed", async () => {
    const store = renderSetting(["only reply"]);

    fireEvent.click(screen.getByRole("button", { name: "Remove quick reply" }));

    await waitFor(() => {
      expect(savedTexts(store)).toStrictEqual([]);
      expect(screen.queryByRole("textbox")).toBeNull();
    });
  });

  it("adds a blank fiftieth row and then disables Add", async () => {
    renderSetting(Array.from({ length: 49 }, (_, index) => `reply ${index}`));
    const addButton = screen.getByRole("button", { name: "Add" });

    expect((addButton as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(addButton);

    expect(
      (screen.getByLabelText("Quick reply 50") as HTMLTextAreaElement).value,
    ).toBe("");
    expect((addButton as HTMLButtonElement).disabled).toBe(true);
  });

  it("normalizes a cleared fiftieth row so Add can create its replacement", async () => {
    const store = renderSetting(
      Array.from({ length: 50 }, (_, index) => `reply ${index}`),
    );
    const row = screen.getByLabelText("Quick reply 50");

    fireEvent.focus(row);
    fireEvent.change(row, { target: { value: "" } });
    fireEvent.blur(row);

    await waitFor(() => {
      expect(savedTexts(store)).toStrictEqual(
        Array.from({ length: 49 }, (_, index) => `reply ${index}`),
      );
      expect(screen.queryByLabelText("Quick reply 50")).toBeNull();
      expect(
        (screen.getByRole("button", { name: "Add" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(
      (screen.getByLabelText("Quick reply 50") as HTMLTextAreaElement).value,
    ).toBe("");
  });

  it("sets the text control maximum length to 1024 characters", () => {
    renderSetting();

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const row = screen.getByLabelText("Quick reply 1");

    expect(row.getAttribute("maxlength")).toBe("1024");
    expect((row as HTMLTextAreaElement).maxLength).toBe(1024);
  });

  it("removes a neighboring row from the latest remote list after focus moves", async () => {
    const store = renderSetting(["draft one", "draft two"]);
    const focusedRow = screen.getByLabelText("Quick reply 2");

    fireEvent.focus(focusedRow);
    act(() => {
      store.set(
        quickRepliesAtom,
        asReplies(["remote one", "remote two", "remote three"]),
      );
    });
    fireEvent.blur(focusedRow);
    fireEvent.click(
      screen.getAllByRole("button", { name: "Remove quick reply" })[0]!,
    );

    await waitFor(() => {
      expect(savedTexts(store)).toStrictEqual(["remote two", "remote three"]);
      expect(
        (screen.getByLabelText("Quick reply 1") as HTMLTextAreaElement).value,
      ).toBe("remote two");
      expect(
        (screen.getByLabelText("Quick reply 2") as HTMLTextAreaElement).value,
      ).toBe("remote three");
    });
  });

  describe("aliases", () => {
    const text = (index: number) =>
      screen.getByLabelText(`Quick reply ${index}`) as HTMLTextAreaElement;
    const alias = (index: number) =>
      screen.getByLabelText(
        `Alias for quick reply ${index}`,
      ) as HTMLInputElement;

    it("saves an alias with its message", async () => {
      const store = renderSetting();

      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      fireEvent.focus(text(1));
      fireEvent.change(text(1), { target: { value: "run the full suite" } });
      fireEvent.change(alias(1), { target: { value: " tests " } });
      fireEvent.blur(text(1));

      await waitFor(() => {
        expect(store.get(quickRepliesAtom)).toStrictEqual([
          { text: "run the full suite", label: "tests" },
        ]);
      });
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("removes the alias when it is cleared", async () => {
      const store = renderSetting([
        { text: "run the full suite", label: "tests" },
      ]);

      fireEvent.focus(alias(1));
      fireEvent.change(alias(1), { target: { value: "  " } });
      fireEvent.blur(alias(1));

      await waitFor(() => {
        expect(store.get(quickRepliesAtom)).toStrictEqual([
          { text: "run the full suite" },
        ]);
      });
      expect(alias(1).value).toBe("");
    });

    it("keeps and saves a row when the alias is typed first and focus moves to the message", async () => {
      const store = renderSetting();

      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      fireEvent.focus(alias(1));
      fireEvent.change(alias(1), { target: { value: "tests" } });
      fireEvent.blur(alias(1), { relatedTarget: text(1) });
      fireEvent.focus(text(1), { relatedTarget: alias(1) });

      expect(store.get(quickRepliesAtom)).toStrictEqual([]);
      expect(alias(1).value).toBe("tests");

      fireEvent.change(text(1), { target: { value: "run the suite" } });
      fireEvent.blur(text(1));

      await waitFor(() => {
        expect(store.get(quickRepliesAtom)).toStrictEqual([
          { text: "run the suite", label: "tests" },
        ]);
      });
      expect(text(1).value).toBe("run the suite");
      expect(alias(1).value).toBe("tests");
    });

    it("raises no conflict for a second edit after a Cmd+Enter save of an aliased row", async () => {
      const store = renderSetting();

      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      fireEvent.focus(text(1));
      fireEvent.change(alias(1), { target: { value: " tests " } });
      fireEvent.change(text(1), { target: { value: "run the suite" } });
      fireEvent.keyDown(text(1), { key: "Enter", metaKey: true });

      await waitFor(() => {
        expect(store.get(quickRepliesAtom)).toStrictEqual([
          { text: "run the suite", label: "tests" },
        ]);
      });

      fireEvent.change(text(1), { target: { value: "run the suite again" } });
      fireEvent.blur(text(1));

      await waitFor(() => {
        expect(store.get(quickRepliesAtom)).toStrictEqual([
          { text: "run the suite again", label: "tests" },
        ]);
      });
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("commits on Cmd+Enter from the alias field", async () => {
      const store = renderSetting();

      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      fireEvent.focus(alias(1));
      fireEvent.change(text(1), { target: { value: "go" } });
      fireEvent.change(alias(1), { target: { value: "g" } });
      fireEvent.keyDown(alias(1), { key: "Enter", ctrlKey: true });

      await waitFor(() => {
        expect(store.get(quickRepliesAtom)).toStrictEqual([
          { text: "go", label: "g" },
        ]);
      });
    });

    it("limits the alias length to 64 characters", () => {
      renderSetting();

      fireEvent.click(screen.getByRole("button", { name: "Add" }));

      expect(alias(1).maxLength).toBe(64);
      expect(alias(1).placeholder).toBe("Alias (optional)");
    });

    it("keeps a half-filled row through other edits, removals, and a remote reseed", async () => {
      const store = renderSetting(["one", "two"]);

      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      fireEvent.focus(alias(3));
      fireEvent.change(alias(3), { target: { value: "later" } });
      fireEvent.blur(alias(3));
      expect(
        screen.getByText("Not saved until it has a message."),
      ).toBeTruthy();

      fireEvent.focus(text(1));
      fireEvent.change(text(1), { target: { value: "one!" } });
      fireEvent.blur(text(1));

      await waitFor(() => {
        expect(store.get(quickRepliesAtom)).toStrictEqual([
          { text: "one!" },
          { text: "two" },
        ]);
      });
      expect(alias(3).value).toBe("later");

      fireEvent.click(
        screen.getAllByRole("button", { name: "Remove quick reply" })[1]!,
      );

      await waitFor(() => {
        expect(store.get(quickRepliesAtom)).toStrictEqual([{ text: "one!" }]);
      });
      expect(alias(2).value).toBe("later");
      expect(screen.queryByLabelText("Quick reply 3")).toBeNull();

      act(() => {
        store.set(quickRepliesAtom, asReplies(["r1", "r2", "r3"]));
      });

      await waitFor(() => {
        expect(text(3).value).toBe("r3");
      });
      expect(alias(4).value).toBe("later");
      expect(text(4).value).toBe("");
      expect(
        screen.getByText("Not saved until it has a message."),
      ).toBeTruthy();
    });

    it("drops a half-filled row when it is removed", async () => {
      renderSetting(["one"]);

      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      fireEvent.change(alias(2), { target: { value: "later" } });
      fireEvent.click(
        screen.getAllByRole("button", { name: "Remove quick reply" })[1]!,
      );

      await waitFor(() => {
        expect(screen.queryByLabelText("Quick reply 2")).toBeNull();
      });
      expect(
        screen.queryByText("Not saved until it has a message."),
      ).toBeNull();
    });

    it("removes a half-filled row during a remote-change conflict", async () => {
      const store = renderSetting(["one"]);

      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      fireEvent.change(alias(2), { target: { value: "later" } });
      fireEvent.focus(text(1));
      fireEvent.change(text(1), { target: { value: "one!" } });
      act(() => {
        store.set(quickRepliesAtom, asReplies(["one", "remote"]));
      });
      fireEvent.blur(text(1));

      await waitFor(() => {
        expect(screen.getByRole("alert")).not.toBeNull();
      });
      expect(alias(2).value).toBe("later");

      fireEvent.click(
        screen.getAllByRole("button", { name: "Remove quick reply" })[1]!,
      );

      await waitFor(() => {
        expect(screen.queryByLabelText("Quick reply 2")).toBeNull();
      });
      expect(text(1).value).toBe("one!");
      expect(screen.getByRole("alert")).not.toBeNull();
      expect(store.get(quickRepliesAtom)).toStrictEqual(
        asReplies(["one", "remote"]),
      );
    });

    it("saves the removal of a saved row whose message was just cleared", async () => {
      const store = renderSetting(["one", "two"]);

      fireEvent.focus(text(2));
      fireEvent.change(text(2), { target: { value: "" } });
      fireEvent.click(
        screen.getAllByRole("button", { name: "Remove quick reply" })[1]!,
      );

      await waitFor(() => {
        expect(savedTexts(store)).toStrictEqual(["one"]);
      });
      expect(screen.queryByLabelText("Quick reply 2")).toBeNull();
    });

    it("raises no conflict when the saved label arrives trimmed", async () => {
      const store = renderSetting([{ text: "run", label: "tests" }]);

      fireEvent.focus(alias(1));
      fireEvent.change(alias(1), { target: { value: " tests " } });
      fireEvent.blur(alias(1));
      act(() => {
        store.set(quickRepliesAtom, [{ text: "run", label: "tests" }]);
      });

      fireEvent.focus(text(1));
      fireEvent.change(text(1), { target: { value: "run again" } });
      fireEvent.blur(text(1));

      await waitFor(() => {
        expect(store.get(quickRepliesAtom)).toStrictEqual([
          { text: "run again", label: "tests" },
        ]);
      });
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("treats key order and a missing label as the same saved value", async () => {
      const store = renderSetting([{ text: "run" }]);

      fireEvent.focus(text(1));
      fireEvent.change(text(1), { target: { value: "run now" } });
      act(() => {
        store.set(quickRepliesAtom, [{ text: "run", label: undefined }]);
      });
      fireEvent.blur(text(1));

      await waitFor(() => {
        expect(store.get(quickRepliesAtom)).toStrictEqual([
          { text: "run now" },
        ]);
      });
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });
});
