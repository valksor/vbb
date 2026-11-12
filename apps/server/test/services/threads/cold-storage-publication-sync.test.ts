import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coldThreadArchives } from "@bb/db";
import { eq } from "drizzle-orm";
import {
  coldPath,
  createSourceFixture,
  moveThread,
  readEvents,
  restoreHistory,
  runColdDataDirCleanups,
  seedThread,
} from "../../helpers/cold-data-dir.js";

const syncRecorder = vi.hoisted(() => ({
  failOn: null as string | null,
  onSync: null as ((path: string) => void) | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const path = String(args[0]);
      const originalSync = handle.sync.bind(handle);
      handle.sync = async () => {
        syncRecorder.onSync?.(path);
        if (syncRecorder.failOn === path) {
          throw Object.assign(new Error("injected sync failure"), {
            code: "EIO",
          });
        }
        await originalSync();
      };
      return handle;
    },
  };
});

beforeEach(() => {
  syncRecorder.failOn = null;
  syncRecorder.onSync = null;
});

afterEach(async () => {
  syncRecorder.failOn = null;
  syncRecorder.onSync = null;
  await runColdDataDirCleanups();
});

describe("cold archive durable publication", () => {
  it("syncs the file, its directory, the history root and the data directory in order before the database deletes any row", async () => {
    const fixture = await createSourceFixture();
    const threadId = seedThread(fixture, "sync-order");
    const baseline = readEvents(fixture.db, threadId);
    const syncs: { hotRows: number; path: string }[] = [];
    syncRecorder.onSync = (path) => {
      syncs.push({
        hotRows: readEvents(fixture.db, threadId).length,
        path,
      });
    };

    await moveThread(fixture.service, threadId);

    const root = join(fixture.dataDir, "cold-history");
    const directory = join(root, threadId);
    const published = syncs.filter(
      (entry) =>
        entry.path.startsWith(directory) ||
        entry.path === directory ||
        entry.path === root ||
        entry.path === fixture.dataDir,
    );
    const paths = published.map((entry) => entry.path);
    expect(paths[0]).toMatch(/\.partial$/);
    expect(paths.slice(1, 4)).toEqual([directory, root, fixture.dataDir]);
    expect(published.slice(0, 4).map((entry) => entry.hotRows)).toEqual([
      baseline.length,
      baseline.length,
      baseline.length,
      baseline.length,
    ]);
    expect(readEvents(fixture.db, threadId).length).toBeLessThan(
      baseline.length,
    );
    expect(coldPath(fixture.db, threadId)).toContain(threadId);
  });

  it.each([
    { boundary: "the temporary file", target: "partial" },
    { boundary: "the thread directory", target: "directory" },
    { boundary: "the history root", target: "root" },
    { boundary: "the data directory", target: "dataDir" },
  ] as const)(
    "keeps the database authoritative and readable when syncing $boundary fails, and moves after a retry",
    async ({ target }) => {
      const fixture = await createSourceFixture();
      const threadId = seedThread(fixture, `sync-${target}`);
      const baseline = readEvents(fixture.db, threadId);
      const root = join(fixture.dataDir, "cold-history");
      const directory = join(root, threadId);
      const matches = (path: string): boolean => {
        switch (target) {
          case "partial":
            return path.startsWith(directory) && path.endsWith(".partial");
          case "directory":
            return path === directory;
          case "root":
            return path === root;
          case "dataDir":
            return path === fixture.dataDir;
        }
      };
      syncRecorder.onSync = (path) => {
        if (syncRecorder.failOn === null && matches(path)) {
          syncRecorder.failOn = path;
        }
      };

      await expect(fixture.service.archiveThread(threadId)).rejects.toThrow(
        "injected sync failure",
      );

      expect(readEvents(fixture.db, threadId)).toEqual(baseline);
      expect(
        fixture.db
          .select({ state: coldThreadArchives.state })
          .from(coldThreadArchives)
          .where(eq(coldThreadArchives.threadId, threadId))
          .get()?.state ?? "hot",
      ).toBe("hot");

      syncRecorder.failOn = null;
      syncRecorder.onSync = null;
      await moveThread(fixture.service, threadId);
      await expect(restoreHistory(fixture.service, threadId)).resolves.toEqual({
        state: "ready",
      });
      expect(readEvents(fixture.db, threadId)).toEqual(baseline);
    },
    60_000,
  );
});
