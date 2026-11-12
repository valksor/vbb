import { overwriteStoredUiPreference } from "@bb/db";
import { expect, it } from "vitest";
import { readJson } from "../helpers/json.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

async function listPreferences(harness: TestAppHarness): Promise<Response> {
  return harness.app.request("/api/v1/preferences/ui");
}

async function putPreference(
  harness: TestAppHarness,
  key: string,
  body: { expectedRevision: number; value: unknown },
): Promise<Response> {
  return harness.app.request(`/api/v1/preferences/ui/${key}`, {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
    method: "PUT",
  });
}

async function resetPreference(
  harness: TestAppHarness,
  key: string,
): Promise<Response> {
  return harness.app.request(`/api/v1/preferences/ui/${key}`, {
    method: "DELETE",
  });
}

it("persists, validates, and resets quick replies", async () => {
  await withTestHarness(async (harness) => {
    const key = "composer.quickReplies";
    const response = await putPreference(harness, key, {
      expectedRevision: 0,
      value: [" continue ", "run the tests"],
    });
    expect(response.status).toBe(200);
    const expected = [{ text: "continue" }, { text: "run the tests" }];
    const saved = await readJson(response);
    expect(saved).toMatchObject({ key, revision: 1 });
    expect(saved).toHaveProperty("value", expected);
    const listed = await readJson(await listPreferences(harness));
    expect(listed).toMatchObject({ preferences: { [key]: { revision: 1 } } });
    expect(listed).toHaveProperty(["preferences", key, "value"], expected);
    for (const value of [
      [""],
      [" "],
      Array.from({ length: 51 }, () => "x"),
      ["x".repeat(1_025)],
      [{ text: "x", label: "l".repeat(65) }],
      [{ text: "  ", label: "tests" }],
    ]) {
      expect(
        (await putPreference(harness, key, { expectedRevision: 1, value }))
          .status,
      ).toBe(400);
    }
    expect(
      (await putPreference(harness, key, { expectedRevision: 0, value: [] }))
        .status,
    ).toBe(409);
    expect(await readJson(await resetPreference(harness, key))).toMatchObject({
      key,
      revision: 2,
      value: [],
    });
  });
});

it("round-trips quick replies in object form", async () => {
  await withTestHarness(async (harness) => {
    const key = "composer.quickReplies";
    const value = [
      { text: "run the full test suite", label: "tests" },
      { text: "continue" },
    ];
    const saved = await readJson(
      await putPreference(harness, key, { expectedRevision: 0, value }),
    );
    expect(saved).toMatchObject({ key, revision: 1 });
    expect(saved).toHaveProperty("value", value);
    const listed = await readJson(await listPreferences(harness));
    expect(listed).toMatchObject({ preferences: { [key]: { revision: 1 } } });
    expect(listed).toHaveProperty(["preferences", key, "value"], value);
  });
});

it("reads a stored legacy string list back as objects", async () => {
  await withTestHarness(async (harness) => {
    const key = "composer.quickReplies";
    overwriteStoredUiPreference(harness.deps.db, {
      key,
      valueJson: JSON.stringify(["continue"]),
    });
    const listed = await readJson(await listPreferences(harness));
    expect(listed).toMatchObject({ preferences: { [key]: { revision: 1 } } });
    expect(listed).toHaveProperty(
      ["preferences", key, "value"],
      [{ text: "continue" }],
    );
  });
});
