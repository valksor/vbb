import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerMovedFile } from "@bb/server-archive";
import { probeServerProduct } from "../src/host-daemon-ownership.fork.js";
import {
  startMovedResponder,
  type MovedResponder,
} from "../src/moved-responder.js";

const MOVED_FILE: ServerMovedFile = {
  connectHandle: "sawyer",
  fromHostId: "host-old",
  mode: "connect",
  moveId: "move-1",
  movedAt: 1_757_000_000_000,
  oldCopyEntries: [],
  serverUrl: "https://desk.example.com",
  toHostId: "host-new",
  toHostName: "desk",
  version: 1,
};

const responders: MovedResponder[] = [];

afterEach(async () => {
  await Promise.all(responders.splice(0).map((responder) => responder.close()));
});

async function listen(): Promise<number> {
  const responder = await startMovedResponder({
    bindHost: "127.0.0.1",
    movedFile: MOVED_FILE,
    onError: () => undefined,
    port: 0,
  });
  if (responder === null) {
    throw new Error("Responder did not listen");
  }
  responders.push(responder);
  return responder.port;
}

function getJson(port: number, path: string): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, reject) => {
    httpRequest({ host: "127.0.0.1", path, port }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolveBody(
          JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >,
        ),
      );
    })
      .on("error", reject)
      .end();
  });
}

describe("moved responder product identity", () => {
  it("reports product vbb on /health, so a second vbb is not told to quit official bb", async () => {
    const port = await listen();

    expect((await getJson(port, "/health")).product).toBe("vbb");
    expect(await probeServerProduct(`http://127.0.0.1:${port}/health`)).toBe(
      "vbb",
    );
  });

  it("adds no product field to other API errors", async () => {
    const port = await listen();

    expect(await getJson(port, "/api/v1/threads")).not.toHaveProperty(
      "product",
    );
  });
});
