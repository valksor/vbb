import { describe, expect, it } from "vitest";
import { createBbSdk } from "../src/core.js";
import { createHttpTransport } from "../src/transport-http.js";

const space = {
  id: "spc_one",
  name: "One",
  brief: "",
  briefUpdatedBy: null,
  directory: "/data/spaces/spc_one",
  directoryRoot: null,
  directoryLocked: false,
  projectIds: [],
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
};

function createSdk(handler: (request: Request) => Response) {
  const requests: Request[] = [];
  const sdk = createBbSdk({
    transport: createHttpTransport({
      baseUrl: "http://bb.test",
      runtime: "node",
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        return handler(request);
      },
    }),
  });
  return { requests, sdk };
}

describe("experimental_spaces", () => {
  it("lists and reads Spaces from their routes", async () => {
    const detail = { ...space, threads: [], summaries: [] };
    const { requests, sdk } = createSdk((request) =>
      Response.json(request.url.endsWith("/spc_one") ? detail : [space]),
    );

    await expect(sdk.experimental_spaces.list()).resolves.toEqual([space]);
    await expect(
      sdk.experimental_spaces.get({ id: "spc_one" }),
    ).resolves.toEqual(detail);

    expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET http://bb.test/api/v1/spaces",
      "GET http://bb.test/api/v1/spaces/spc_one",
    ]);
  });

  it("creates, updates and deletes through the body routes", async () => {
    const { requests, sdk } = createSdk((request) =>
      request.method === "DELETE"
        ? Response.json({
            id: "spc_one",
            directory: space.directory,
            updatedThreadCount: 0,
          })
        : Response.json(space, { status: request.method === "POST" ? 201 : 200 }),
    );

    await sdk.experimental_spaces.create({ name: "One", brief: "b" });
    await sdk.experimental_spaces.update({ id: "spc_one", brief: "c" });
    await sdk.experimental_spaces.delete({ id: "spc_one" });

    expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "POST http://bb.test/api/v1/spaces",
      "PATCH http://bb.test/api/v1/spaces",
      "DELETE http://bb.test/api/v1/spaces",
    ]);
    await expect(requests[0]?.json()).resolves.toEqual({ name: "One", brief: "b" });
    await expect(requests[1]?.json()).resolves.toEqual({ id: "spc_one", brief: "c" });
    await expect(requests[2]?.json()).resolves.toEqual({ id: "spc_one" });
  });

  it("sends the directory root, allowed projects and archive flag unchanged", async () => {
    const { requests, sdk } = createSdk(() => Response.json(space));

    await sdk.experimental_spaces.create({
      name: "One",
      directoryRoot: "~/work",
      projectIds: ["proj_1"],
    });
    await sdk.experimental_spaces.update({
      id: "spc_one",
      directoryRoot: null,
      projectIds: [],
      archived: true,
    });

    await expect(requests[0]?.json()).resolves.toEqual({
      name: "One",
      directoryRoot: "~/work",
      projectIds: ["proj_1"],
    });
    await expect(requests[1]?.json()).resolves.toEqual({
      id: "spc_one",
      directoryRoot: null,
      projectIds: [],
      archived: true,
    });
  });

  it("rejects a response that does not match the Space contract", async () => {
    const { sdk } = createSdk(() => Response.json([{ id: "spc_one" }]));
    await expect(sdk.experimental_spaces.list()).rejects.toThrow();
  });

  it("propagates a conflict error", async () => {
    const { sdk } = createSdk(() =>
      Response.json(
        { code: "space_name_conflict", message: "Space name already exists" },
        { status: 409 },
      ),
    );
    await expect(sdk.experimental_spaces.create({ name: "One" })).rejects.toThrow(
      "Space name already exists",
    );
  });
});

describe("status area Space", () => {
  it("reads the thread's Space name through the Space list", async () => {
    const thread = {
      id: "thr_1",
      projectId: "proj_1",
      environmentId: null,
      providerId: "codex",
      title: null,
      titleFallback: null,
      sectionId: null,
      spaceId: "spc_one",
      status: "idle",
      parentThreadId: null,
      parentNotifications: "auto",
      pinnedAt: null,
    };
    const { sdk } = createSdk((request) => {
      if (request.url.endsWith("/api/v1/spaces")) return Response.json([space]);
      if (request.url.endsWith("/api/v1/threads/thr_1")) return Response.json(thread);
      return Response.json({}, { status: 404 });
    });

    const status = await sdk.status.get({ threadId: "thr_1" });

    expect(status.space).toEqual({ id: "spc_one", name: "One" });
    expect(status.thread?.spaceId).toBe("spc_one");
  });

  it("reports no Space for a thread outside one", async () => {
    const { sdk } = createSdk((request) =>
      request.url.endsWith("/api/v1/threads/thr_1")
        ? Response.json({
            id: "thr_1",
            projectId: "proj_1",
            environmentId: null,
            spaceId: null,
            status: "idle",
            parentNotifications: "auto",
            parentThreadId: null,
            pinnedAt: null,
            title: null,
          })
        : Response.json({}, { status: 404 }),
    );
    const status = await sdk.status.get({ threadId: "thr_1" });
    expect(status.space).toBeNull();
  });
});
