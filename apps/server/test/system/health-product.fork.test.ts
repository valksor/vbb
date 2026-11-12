import { describe, expect, it } from "vitest";
import { serverHealthResponseSchema } from "@bb/host-daemon-contract";
import { withTestHarness } from "../helpers/test-app.js";

describe("server health product field", () => {
  it("reports product vbb and still parses with the unchanged shared schema", async () => {
    await withTestHarness(async (harness) => {
      const response = await harness.app.request("/health");
      const body: unknown = await response.json();

      expect(body).toMatchObject({ ok: true, product: "vbb" });
      expect(serverHealthResponseSchema.safeParse(body)).toMatchObject({
        success: true,
      });
    });
  });

  it("keeps the product field out of the shared schema", () => {
    expect(Object.keys(serverHealthResponseSchema.shape).sort()).toEqual([
      "ok",
      "serverMove",
    ]);
  });

  it("reports the product beside a launch id and a server move", async () => {
    await withTestHarness({ launchId: "launch-9" }, async (harness) => {
      const body = (await (await harness.app.request("/health")).json()) as {
        launchId?: string;
        product?: string;
      };
      expect(body.launchId).toBe("launch-9");
      expect(body.product).toBe("vbb");
      expect(serverHealthResponseSchema.parse(body)).toEqual({ ok: true });
    });
  });
});
