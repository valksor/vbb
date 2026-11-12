// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadQuickRepliesCard } from "./ThreadQuickRepliesCard";

afterEach(cleanup);

describe("ThreadQuickRepliesCard", () => {
  it("renders one button per reply with its Send name", () => {
    render(
      <ThreadQuickRepliesCard
        replies={[{ text: "continue" }, { text: "run the tests" }]}
        onSelect={() => {}}
        action="send"
        disabled={false}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Send “continue”" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Send “run the tests”" }),
    ).toBeTruthy();
  });

  it("selects the clicked reply", () => {
    const onSelect = vi.fn();
    render(
      <ThreadQuickRepliesCard
        replies={[{ text: "continue" }, { text: "stop", label: "halt" }]}
        onSelect={onSelect}
        action="send"
        disabled={false}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send “halt”: stop" }));

    expect(onSelect).toHaveBeenCalledExactlyOnceWith({
      text: "stop",
      label: "halt",
    });
  });

  it("shows the alias on the chip and names both alias and message", () => {
    render(
      <ThreadQuickRepliesCard
        replies={[{ text: "run the full test suite", label: "tests" }]}
        onSelect={() => {}}
        action="send"
        disabled={false}
      />,
    );

    const chip = screen.getByRole("button", {
      name: "Send “tests”: run the full test suite",
    });
    expect(chip.textContent).toBe("tests");
    expect(chip.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("shows no marker when the alias equals the message", () => {
    render(
      <ThreadQuickRepliesCard
        replies={[{ text: "same", label: "same" }]}
        onSelect={() => {}}
        action="send"
        disabled={false}
      />,
    );

    const chip = screen.getByRole("button", { name: "Send “same”" });
    expect(chip.querySelector("svg")).toBeNull();
  });

  it("uses the Insert verb for the insert action", () => {
    render(
      <ThreadQuickRepliesCard
        replies={[{ text: "a" }, { text: "long message", label: "b" }]}
        onSelect={() => {}}
        action="insert"
        disabled={false}
      />,
    );

    expect(screen.getByRole("button", { name: "Insert “a”" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Insert “b”: long message" }),
    ).toBeTruthy();
  });

  it("shows the full message in the tooltip", async () => {
    render(
      <ThreadQuickRepliesCard
        replies={[{ text: "run the full test suite", label: "tests" }]}
        onSelect={() => {}}
        action="send"
        disabled={false}
      />,
    );

    fireEvent.pointerMove(screen.getByRole("button"));

    expect(
      (await screen.findAllByText("run the full test suite")).length,
    ).toBeGreaterThan(0);
  });

  it("marks every button aria-disabled and ignores clicks while disabled", () => {
    const onSelect = vi.fn();
    render(
      <ThreadQuickRepliesCard
        replies={[{ text: "a" }, { text: "b" }]}
        onSelect={onSelect}
        action="send"
        disabled
      />,
    );

    const buttons = screen.getAllByRole("button");
    for (const button of buttons) {
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect((button as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(button);
    }
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("leaves aria-disabled off when enabled", () => {
    render(
      <ThreadQuickRepliesCard
        replies={[{ text: "a" }]}
        onSelect={() => {}}
        action="send"
        disabled={false}
      />,
    );

    expect(screen.getByRole("button").hasAttribute("aria-disabled")).toBe(
      false,
    );
  });

  it("still shows the full message tooltip on a disabled aliased chip", async () => {
    render(
      <ThreadQuickRepliesCard
        replies={[{ text: "run the full test suite", label: "tests" }]}
        onSelect={() => {}}
        action="send"
        disabled
      />,
    );

    fireEvent.pointerMove(screen.getByRole("button"));

    expect(
      (await screen.findAllByText("run the full test suite")).length,
    ).toBeGreaterThan(0);
  });

  it("selects a duplicate reply once from its own button", () => {
    const onSelect = vi.fn();
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      render(
        <ThreadQuickRepliesCard
          replies={[{ text: "same" }, { text: "same" }]}
          onSelect={onSelect}
          action="send"
          disabled={false}
        />,
      );

      fireEvent.click(
        screen.getAllByRole("button", { name: "Send “same”" })[1]!,
      );

      expect(onSelect).toHaveBeenCalledOnce();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});
