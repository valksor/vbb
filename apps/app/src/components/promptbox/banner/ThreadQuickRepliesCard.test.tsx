// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadQuickRepliesCard } from "./ThreadQuickRepliesCard";

afterEach(cleanup);

describe("ThreadQuickRepliesCard", () => {
  it("renders accessible buttons and selects the clicked duplicate", () => {
    const onSelect = vi.fn();
    render(
      <ThreadQuickRepliesCard
        replies={[{ text: "same" }, { text: "same" }]}
        onSelect={onSelect}
        action="send"
        disabled={false}
      />,
    );
    const buttons = screen.getAllByRole("button", { name: "Send “same”" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]!);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({ text: "same" });
  });

  it("does not render for an empty list", () => {
    const { container } = render(
      <ThreadQuickRepliesCard
        replies={[]}
        onSelect={() => {}}
        action="send"
        disabled={false}
      />,
    );
    expect(container.childElementCount).toBe(0);
  });
});
