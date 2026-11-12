import { describe, expect, it } from "vitest";
import {
  COMPOSER_QUICK_REPLIES_MAX_COUNT,
  COMPOSER_QUICK_REPLY_LABEL_MAX_LENGTH,
  UI_PREFERENCE_STRING_MAX_LENGTH,
  getUiPreferenceDefault,
  parseUiPreferenceValue,
} from "../src/ui-preferences.js";

function parse(value: unknown) {
  return parseUiPreferenceValue("composer.quickReplies", value);
}

describe("composer.quickReplies", () => {
  it("defaults to an empty list", () => {
    expect(getUiPreferenceDefault("composer.quickReplies")).toEqual([]);
  });

  it.each([
    {
      name: "legacy strings become objects, keeping duplicates and multiline text",
      input: [" a ", "a", "line one\nline two"],
      expected: [{ text: "a" }, { text: "a" }, { text: "line one\nline two" }],
    },
    {
      name: "object with a label",
      input: [{ text: " run tests ", label: " tests " }],
      expected: [{ text: "run tests", label: "tests" }],
    },
    {
      name: "mixed list drops a blank label",
      input: ["continue", { text: "x", label: "  " }],
      expected: [{ text: "continue" }, { text: "x" }],
    },
    {
      name: "undefined label is omitted",
      input: [{ text: "x", label: undefined }],
      expected: [{ text: "x" }],
    },
    {
      name: "label at the maximum length",
      input: [
        {
          text: "x",
          label: "l".repeat(COMPOSER_QUICK_REPLY_LABEL_MAX_LENGTH),
        },
      ],
      expected: [
        {
          text: "x",
          label: "l".repeat(COMPOSER_QUICK_REPLY_LABEL_MAX_LENGTH),
        },
      ],
    },
    {
      name: "text and count at their maximums",
      input: Array.from({ length: COMPOSER_QUICK_REPLIES_MAX_COUNT }, () =>
        "x".repeat(UI_PREFERENCE_STRING_MAX_LENGTH),
      ),
      expected: Array.from(
        { length: COMPOSER_QUICK_REPLIES_MAX_COUNT },
        () => ({
          text: "x".repeat(UI_PREFERENCE_STRING_MAX_LENGTH),
        }),
      ),
    },
  ])("accepts $name", ({ input, expected }) => {
    expect(parse(input)).toEqual({ success: true, value: expected });
  });

  it("emits keys in text, label order and is idempotent", () => {
    const first = parse([
      { label: "tests", text: "run tests" },
      "continue",
      { text: "x", label: " " },
    ]);
    expect(first.success).toBe(true);
    if (!first.success) {
      return;
    }
    expect(Object.keys(first.value[0] ?? {})).toEqual(["text", "label"]);
    expect(Object.keys(first.value[2] ?? {})).toEqual(["text"]);
    expect(parse(first.value)).toEqual(first);
  });

  it.each([
    { name: "null", input: null },
    { name: "bare string", input: "continue" },
    { name: "blank string", input: [""] },
    { name: "whitespace string", input: ["  "] },
    { name: "blank object text", input: [{ text: "  ", label: "x" }] },
    { name: "missing object text", input: [{ label: "x" }] },
    {
      name: "label over the maximum length",
      input: [
        {
          text: "x",
          label: "l".repeat(COMPOSER_QUICK_REPLY_LABEL_MAX_LENGTH + 1),
        },
      ],
    },
    {
      name: "too many entries",
      input: Array.from(
        { length: COMPOSER_QUICK_REPLIES_MAX_COUNT + 1 },
        () => "x",
      ),
    },
    {
      name: "text over the maximum length",
      input: ["x".repeat(UI_PREFERENCE_STRING_MAX_LENGTH + 1)],
    },
  ])("rejects $name", ({ input }) => {
    expect(parse(input).success).toBe(false);
  });
});
