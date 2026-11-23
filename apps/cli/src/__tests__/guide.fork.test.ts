import { createGuideArea } from "@bb/sdk/node";
import { describe, expect, it } from "vitest";

const CHAPTERS = [
  "threads",
  "thread-inspection",
  "thread-messaging",
  "thread-lifecycle",
  "environments",
  "agent-configuration",
  "providers",
  "projects",
  "machines",
  "maintenance",
  "spend",
  "spaces",
  "terminals",
  "browser",
  "customization",
  "plugins",
  "json",
];

const PROSE_WORDS = new Set([
  "checks",
  "copies",
  "indexes",
  "install",
  "is",
  "itself",
  "keeps",
  "never",
  "normalises",
  "reads",
  "records",
  "resolves",
  "restarted",
  "saves",
  "sent",
  "stops",
]);

function guideText(chapter: string | undefined): string {
  return createGuideArea().render({ chapter }).content;
}

describe("vbb guide", () => {
  it("prints vbb commands in the threads chapter", () => {
    const content = guideText("threads");

    expect(content).toMatch(/^\s*vbb thread spawn /mu);
    expect(content).not.toMatch(/`bb thread/u);
    expect(content).not.toMatch(/^\s*(?:\$ )?bb thread/mu);
  });

  it("leaves no line that starts with a bb command in any chapter", () => {
    for (const chapter of [undefined, ...CHAPTERS]) {
      const leftovers = guideText(chapter)
        .split("\n")
        .flatMap((line) => {
          const word = /^\s*(?:\$ )?bb ([a-z][a-z-]*)/u.exec(line)?.[1];
          return word !== undefined && !PROSE_WORDS.has(word) ? [line] : [];
        });
      expect(leftovers, `chapter ${chapter ?? "overview"}`).toEqual([]);
    }
  });
});
