import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Space, SpaceDetailResponse } from "@bb/server-contract";
import {
  collectLogLines,
  runCommand,
  setupCommandOutputTestEnvironment,
  stubServerApi,
  type CommandRegistrar,
} from "../helpers/command-output-harness.js";
import * as fixtures from "../helpers/command-output-fixtures.js";
import { registerSpaceCommands } from "../../commands/space.fork.js";
import { registerThreadCommands } from "../../commands/thread/index.js";

setupCommandOutputTestEnvironment();

const registerSpace: CommandRegistrar = (program) =>
  registerSpaceCommands(program, () => "http://server");
const registerThread: CommandRegistrar = (program) =>
  registerThreadCommands(program, () => "http://server");
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { force: true, recursive: true });
  }
});

function makeSpace(overrides: Partial<Space> = {}): Space {
  return {
    id: "spc_alpha",
    name: "Alpha",
    brief: "",
    briefUpdatedBy: null,
    directory: "/data/spaces/spc_alpha",
    directoryRoot: null,
    directoryLocked: false,
    projectIds: [],
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeDetail(
  overrides: Partial<SpaceDetailResponse> = {},
): SpaceDetailResponse {
  return {
    ...makeSpace(),
    threads: [],
    summaries: [],
    ...overrides,
  };
}

async function tempFile(name: string, content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vbb-space-cli-"));
  tempDirs.push(dir);
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
}

function logs(): string[] {
  return collectLogLines(vi.mocked(console.log));
}

function errors(): string[] {
  return collectLogLines(vi.mocked(console.error));
}

describe("vbb space list", () => {
  it("prints each Space with its id, name and directory", async () => {
    stubServerApi({
      "v1.spaces.$get": vi.fn(async () => [
        makeSpace(),
        makeSpace({ id: "spc_beta", name: "Beta", directory: "/data/spaces/spc_beta" }),
      ]),
    });

    await runCommand(["space", "list"], registerSpace);

    const output = logs().join("\n");
    expect(output).toContain("spc_alpha");
    expect(output).toContain("Beta");
    expect(output).toContain("/data/spaces/spc_beta");
  });

  it("hides archived Spaces unless --archived is given", async () => {
    stubServerApi({
      "v1.spaces.$get": vi.fn(async () => [
        makeSpace(),
        makeSpace({ id: "spc_old", name: "Old", archivedAt: 5 }),
      ]),
    });

    await runCommand(["space", "list"], registerSpace);
    expect(logs().join("\n")).not.toContain("spc_old");

    vi.mocked(console.log).mockClear();
    await runCommand(["space", "list", "--archived"], registerSpace);
    expect(logs().join("\n")).toContain("Old (archived)");

    vi.mocked(console.log).mockClear();
    await runCommand(["space", "list", "--json"], registerSpace);
    expect(JSON.parse(logs()[0] ?? "")).toEqual([makeSpace()]);
  });

  it("prints JSON and an empty message", async () => {
    stubServerApi({ "v1.spaces.$get": vi.fn(async () => [makeSpace()]) });
    await runCommand(["space", "list", "--json"], registerSpace);
    expect(JSON.parse(logs()[0] ?? "")).toEqual([makeSpace()]);

    vi.mocked(console.log).mockClear();
    stubServerApi({ "v1.spaces.$get": vi.fn(async () => []) });
    await runCommand(["space", "list"], registerSpace);
    expect(logs()).toEqual(["No Spaces found"]);
  });
});

describe("vbb space create", () => {
  it("creates a Space and prints its id, name and directory", async () => {
    const post = vi.fn(async () => makeSpace({ brief: "Goal" }));
    stubServerApi({ "v1.spaces.$post": post });

    await runCommand(
      ["space", "create", "Alpha", "--brief", "Goal"],
      registerSpace,
    );

    expect(post).toHaveBeenCalledWith({ json: { name: "Alpha", brief: "Goal" } });
    expect(logs()).toEqual([
      "Space created: spc_alpha",
      "Name: Alpha",
      "Directory: /data/spaces/spc_alpha",
      "Allowed projects: (none: any project is allowed)",
    ]);
  });

  it("sends the directory and the allowed projects resolved by id or name", async () => {
    const post = vi.fn(async () =>
      makeSpace({ directoryRoot: "/work", projectIds: ["proj_1", "proj_2"] }),
    );
    stubServerApi({
      "v1.projects.$get": vi.fn(async () => [
        { id: "proj_1", name: "Payments" },
        { id: "proj_2", name: "Web" },
      ]),
      "v1.spaces.$post": post,
    });

    await runCommand(
      [
        "space", "create", "Alpha",
        "--directory", "/work",
        "--project", "payments",
        "--project", "proj_2",
      ],
      registerSpace,
    );

    expect(post).toHaveBeenCalledWith({
      json: {
        name: "Alpha",
        directoryRoot: "/work",
        projectIds: ["proj_1", "proj_2"],
      },
    });
    expect(logs()).toContain("Allowed projects: proj_1, proj_2");
  });

  it("fails for an unknown project before calling the server", async () => {
    const post = vi.fn(async () => makeSpace());
    stubServerApi({
      "v1.projects.$get": vi.fn(async () => [{ id: "proj_1", name: "Payments" }]),
      "v1.spaces.$post": post,
    });

    await expect(
      runCommand(
        ["space", "create", "Alpha", "--project", "Nope"],
        registerSpace,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(post).not.toHaveBeenCalled();
  });

  it("reads the brief from a file and omits it when none is given", async () => {
    const post = vi.fn(async () => makeSpace());
    stubServerApi({ "v1.spaces.$post": post });
    const path = await tempFile("brief.md", "From a file\nsecond line\n");

    await runCommand(
      ["space", "create", "Alpha", "--brief-file", path],
      registerSpace,
    );
    await runCommand(["space", "create", "Alpha"], registerSpace);

    expect(post).toHaveBeenNthCalledWith(1, {
      json: { name: "Alpha", brief: "From a file\nsecond line" },
    });
    expect(post).toHaveBeenNthCalledWith(2, { json: { name: "Alpha" } });
  });

  it("rejects --brief together with --brief-file before calling the server", async () => {
    const post = vi.fn(async () => makeSpace());
    stubServerApi({ "v1.spaces.$post": post });
    const path = await tempFile("brief.md", "x");

    await expect(
      runCommand(
        ["space", "create", "Alpha", "--brief", "a", "--brief-file", path],
        registerSpace,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(post).not.toHaveBeenCalled();
    expect(errors().join("\n")).toContain(
      "Provide only one of --brief or --brief-file.",
    );
  });
});

describe("vbb space show", () => {
  const detail = makeDetail({
    brief: "Ship it",
    briefUpdatedBy: "thr_editor",
    threads: [
      {
        id: "thr_1",
        title: "Build API",
        projectId: "proj_1",
        projectName: "Payments",
        status: "active",
        archivedAt: null,
      },
      {
        id: "thr_2",
        title: null,
        projectId: "proj_personal",
        projectName: "Personal",
        status: "idle",
        archivedAt: 5,
      },
    ],
    summaries: [
      { threadId: "thr_1", summary: "Endpoint done.", updatedAt: 2, kind: "model-generated" },
    ],
  });

  it("shows the Space of the current thread with brief, threads and labelled summaries", async () => {
    vi.stubEnv("BB_THREAD_ID", "thr_1");
    const getSpace = vi.fn(async () => detail);
    stubServerApi({
      "v1.threads.:id.$get": vi.fn(async () =>
        fixtures.makeThread({ id: "thr_1", projectId: "proj_1", providerId: "codex", spaceId: "spc_alpha" }),
      ),
      "v1.spaces.:id.$get": getSpace,
    });

    await runCommand(["space", "show"], registerSpace);

    expect(getSpace).toHaveBeenCalledWith({ param: { id: "spc_alpha" } });
    const output = logs().join("\n");
    expect(output).toContain("Space: Alpha (spc_alpha)");
    expect(output).toContain("Brief last edited by: thr_editor");
    expect(output).toContain("Ship it");
    expect(output).toContain("Build API");
    expect(output).toContain("archived");
    expect(output).toContain("Summaries (model-generated):");
    expect(output).toContain("thr_1: Endpoint done.");
  });

  it("names the user as the editor when no thread edited the brief", async () => {
    stubServerApi({
      "v1.spaces.$get": vi.fn(async () => [makeSpace()]),
      "v1.spaces.:id.$get": vi.fn(async () => makeDetail()),
    });

    await runCommand(["space", "show", "Alpha"], registerSpace);

    const output = logs().join("\n");
    expect(output).toContain("Brief last edited by: user");
    expect(output).toContain("(empty)");
    expect(output).not.toContain("Summaries");
  });

  it("fails when the current thread is not in a Space or there is no thread", async () => {
    vi.stubEnv("BB_THREAD_ID", "thr_lonely");
    stubServerApi({
      "v1.threads.:id.$get": vi.fn(async () =>
        fixtures.makeThread({ id: "thr_lonely", projectId: "proj_1", providerId: "codex", spaceId: null }),
      ),
    });
    await expect(runCommand(["space", "show"], registerSpace)).rejects.toThrow(
      "process.exit:1",
    );
    expect(errors().join("\n")).toContain(
      "This thread is not in a Space; pass a Space id or name",
    );

    vi.mocked(console.error).mockClear();
    vi.stubEnv("BB_THREAD_ID", undefined);
    await expect(runCommand(["space", "show"], registerSpace)).rejects.toThrow(
      "process.exit:1",
    );
    expect(errors().join("\n")).toContain(
      "This thread is not in a Space; pass a Space id or name",
    );
  });

  it("prints the directory root, lock, allowed projects and archive state", async () => {
    stubServerApi({
      "v1.spaces.$get": vi.fn(async () => [makeSpace()]),
      "v1.spaces.:id.$get": vi.fn(async () =>
        makeDetail({
          directoryRoot: "/work",
          directory: "/work/.bb/spaces/spc_alpha",
          directoryLocked: true,
          projectIds: ["proj_1"],
          archivedAt: Date.parse("2026-01-02T03:04:05.000Z"),
        }),
      ),
    });

    await runCommand(["space", "show", "spc_alpha"], registerSpace);

    const output = logs();
    expect(output).toContain("Directory root: /work");
    expect(output).toContain("Directory: /work/.bb/spaces/spc_alpha");
    expect(output).toContain("Directory locked: yes");
    expect(output).toContain("Allowed projects: proj_1");
    expect(output).toContain("Archived: 2026-01-02T03:04:05.000Z");
  });

  it("prints the detail as JSON", async () => {
    stubServerApi({
      "v1.spaces.$get": vi.fn(async () => [makeSpace()]),
      "v1.spaces.:id.$get": vi.fn(async () => detail),
    });
    await runCommand(["space", "show", "spc_alpha", "--json"], registerSpace);
    expect(JSON.parse(logs()[0] ?? "")).toEqual(detail);
  });
});

describe("vbb space update", () => {
  it("resolves a name and sends only the changed fields", async () => {
    const patch = vi.fn(async () => makeSpace({ name: "Renamed" }));
    stubServerApi({
      "v1.spaces.$get": vi.fn(async () => [makeSpace()]),
      "v1.spaces.$patch": patch,
    });

    await runCommand(
      ["space", "update", "Alpha", "--name", "Renamed"],
      registerSpace,
    );
    await runCommand(
      ["space", "update", "spc_alpha", "--brief", "New brief"],
      registerSpace,
    );

    expect(patch).toHaveBeenNthCalledWith(1, {
      json: { id: "spc_alpha", name: "Renamed" },
    });
    expect(patch).toHaveBeenNthCalledWith(2, {
      json: { id: "spc_alpha", brief: "New brief" },
    });
    expect(logs()[0]).toBe("Space updated: Renamed (spc_alpha)");
  });

  it("sends the directory, clears it, and replaces or clears the projects", async () => {
    const patch = vi.fn(async () => makeSpace());
    stubServerApi({
      "v1.projects.$get": vi.fn(async () => [{ id: "proj_1", name: "Payments" }]),
      "v1.spaces.$get": vi.fn(async () => [makeSpace()]),
      "v1.spaces.$patch": patch,
    });

    await runCommand(
      ["space", "update", "Alpha", "--directory", "~/work", "--project", "Payments"],
      registerSpace,
    );
    await runCommand(
      ["space", "update", "Alpha", "--clear-directory", "--clear-projects"],
      registerSpace,
    );

    expect(patch).toHaveBeenNthCalledWith(1, {
      json: { id: "spc_alpha", directoryRoot: "~/work", projectIds: ["proj_1"] },
    });
    expect(patch).toHaveBeenNthCalledWith(2, {
      json: { id: "spc_alpha", directoryRoot: null, projectIds: [] },
    });
  });

  it("rejects --directory with --clear-directory and --project with --clear-projects", async () => {
    const patch = vi.fn(async () => makeSpace());
    stubServerApi({
      "v1.projects.$get": vi.fn(async () => [{ id: "proj_1", name: "Payments" }]),
      "v1.spaces.$get": vi.fn(async () => [makeSpace()]),
      "v1.spaces.$patch": patch,
    });

    await expect(
      runCommand(
        ["space", "update", "Alpha", "--directory", "/x", "--clear-directory"],
        registerSpace,
      ),
    ).rejects.toThrow("process.exit:1");
    await expect(
      runCommand(
        ["space", "update", "Alpha", "--project", "proj_1", "--clear-projects"],
        registerSpace,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(patch).not.toHaveBeenCalled();
  });

  it("rejects an update with no change and --brief with --brief-file", async () => {
    const patch = vi.fn(async () => makeSpace());
    stubServerApi({
      "v1.spaces.$get": vi.fn(async () => [makeSpace()]),
      "v1.spaces.$patch": patch,
    });
    const path = await tempFile("brief.md", "x");

    await expect(
      runCommand(["space", "update", "Alpha"], registerSpace),
    ).rejects.toThrow("process.exit:1");
    await expect(
      runCommand(
        ["space", "update", "Alpha", "--brief", "a", "--brief-file", path],
        registerSpace,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(patch).not.toHaveBeenCalled();
  });
});

describe("vbb space archive and unarchive", () => {
  it("sends archived true and false by resolved id", async () => {
    const patch = vi.fn(async () => makeSpace({ archivedAt: 5 }));
    stubServerApi({
      "v1.spaces.$get": vi.fn(async () => [makeSpace()]),
      "v1.spaces.$patch": patch,
    });

    await runCommand(["space", "archive", "Alpha"], registerSpace);
    await runCommand(["space", "unarchive", "spc_alpha"], registerSpace);

    expect(patch).toHaveBeenNthCalledWith(1, {
      json: { id: "spc_alpha", archived: true },
    });
    expect(patch).toHaveBeenNthCalledWith(2, {
      json: { id: "spc_alpha", archived: false },
    });
    expect(logs()).toEqual([
      "Space archived: Alpha (spc_alpha)",
      "Space unarchived: Alpha (spc_alpha)",
    ]);
  });
});

describe("vbb space delete", () => {
  it("deletes by name and says the directory was kept", async () => {
    const del = vi.fn(async () => ({
      id: "spc_alpha",
      directory: "/data/spaces/spc_alpha",
      updatedThreadCount: 2,
    }));
    stubServerApi({
      "v1.spaces.$get": vi.fn(async () => [makeSpace()]),
      "v1.spaces.$delete": del,
    });

    await runCommand(["space", "delete", "Alpha"], registerSpace);

    expect(del).toHaveBeenCalledWith({ json: { id: "spc_alpha" } });
    expect(logs()).toEqual([
      "Deleted Space Alpha. Its threads are back in their projects. The directory /data/spaces/spc_alpha was kept.",
    ]);
  });

  it("fails and lists the candidates when a name matches several Spaces only by case", async () => {
    const del = vi.fn();
    stubServerApi({
      "v1.spaces.$get": vi.fn(async () => [
        makeSpace({ id: "spc_one", name: "Alpha" }),
        makeSpace({ id: "spc_two", name: "ALPHA" }),
      ]),
      "v1.spaces.$delete": del,
    });

    await expect(
      runCommand(["space", "delete", "alpha"], registerSpace),
    ).rejects.toThrow("process.exit:1");

    expect(errors().join("\n")).toContain(
      'Space name "alpha" is ambiguous; use one of: spc_one (Alpha), spc_two (ALPHA)',
    );
    expect(del).not.toHaveBeenCalled();
  });

  it("prefers an exact name over a case-folded match", async () => {
    const del = vi.fn(async () => ({
      id: "spc_two",
      directory: "/data/spaces/spc_two",
      updatedThreadCount: 0,
    }));
    stubServerApi({
      "v1.spaces.$get": vi.fn(async () => [
        makeSpace({ id: "spc_one", name: "Alpha" }),
        makeSpace({ id: "spc_two", name: "alpha" }),
      ]),
      "v1.spaces.$delete": del,
    });

    await runCommand(["space", "delete", "alpha"], registerSpace);

    expect(del).toHaveBeenCalledWith({ json: { id: "spc_two" } });
  });

  it("fails with a hint for an unknown Space", async () => {
    stubServerApi({ "v1.spaces.$get": vi.fn(async () => [makeSpace()]) });
    await expect(
      runCommand(["space", "delete", "Nope"], registerSpace),
    ).rejects.toThrow("process.exit:1");
    expect(errors().join("\n")).toContain('No Space matches "Nope".');
  });
});

describe("Space flags on thread commands", () => {
  const spaces = vi.fn(async () => [
    makeSpace(),
    makeSpace({ id: "spc_none", name: "Plain" }),
  ]);

  it("bb thread spawn --space sends the resolved spaceId", async () => {
    const post = vi.fn(async () =>
      fixtures.makeThread({ id: "thr_new", projectId: "proj-1", providerId: "codex", spaceId: "spc_alpha" }),
    );
    stubServerApi({ "v1.spaces.$get": spaces, "v1.threads.$post": post });

    await runCommand(
      ["thread", "spawn", "--project", "proj-1", "--prompt", "work", "--space", "Alpha"],
      registerThread,
    );

    expect(post).toHaveBeenCalledWith({
      json: expect.objectContaining({ spaceId: "spc_alpha" }),
    });
  });

  it("bb thread spawn --space without --project sends the personal project", async () => {
    const post = vi.fn(async () =>
      fixtures.makeThread({ id: "thr_new", projectId: "proj_personal", providerId: "codex", spaceId: "spc_alpha" }),
    );
    stubServerApi({ "v1.spaces.$get": spaces, "v1.threads.$post": post });

    await runCommand(
      ["thread", "spawn", "--space", "Alpha", "--prompt", "work"],
      registerThread,
    );

    expect(post).toHaveBeenCalledWith({
      json: expect.objectContaining({
        projectId: "proj_personal",
        spaceId: "spc_alpha",
      }),
    });
  });

  it("bb thread spawn without --project and --space fails with code missing_required", async () => {
    const stderrWrite = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);

    await expect(
      runCommand(["thread", "spawn", "--prompt", "work"], registerThread),
    ).rejects.toThrow("process.exit:1");

    expect(stderrWrite).toHaveBeenCalledWith(
      expect.stringContaining(
        "error: required option '--project <id>' not specified",
      ),
    );
  });

  it("bb thread update --space moves a thread and none clears it", async () => {
    const patch = vi.fn(async () =>
      fixtures.makeThread({ id: "thr_1", projectId: "proj-1", providerId: "codex", spaceId: "spc_alpha" }),
    );
    stubServerApi({ "v1.spaces.$get": spaces, "v1.threads.:id.$patch": patch });

    await runCommand(["thread", "update", "thr_1", "--space", "Alpha"], registerThread);
    await runCommand(["thread", "update", "thr_1", "--space", "none"], registerThread);

    expect(patch).toHaveBeenNthCalledWith(1, {
      param: { id: "thr_1" },
      json: { spaceId: "spc_alpha" },
    });
    expect(patch).toHaveBeenNthCalledWith(2, {
      param: { id: "thr_1" },
      json: { spaceId: null },
    });
    expect(logs()).toContain("Space: spc_alpha");
  });

  it("bb thread list --space filters by the resolved id", async () => {
    const get = vi.fn(async () => []);
    stubServerApi({ "v1.spaces.$get": spaces, "v1.threads.$get": get });

    await runCommand(["thread", "list", "--space", "spc_alpha"], registerThread);

    expect(get).toHaveBeenCalledWith({
      query: expect.objectContaining({ spaceId: "spc_alpha" }),
    });
  });
});
