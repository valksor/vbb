import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SERVER_PORT,
  UPDATE_PAUSE_OPERATION_PREFIX,
  UPDATE_PAUSE_STATE_FILE_NAME,
} from "./vbb-brand.fork.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

void test("the updaters' default server port is the brand's production port", async () => {
  const brand = await readFile(
    path.join(repoRoot, "packages", "config", "src", "brand.fork.ts"),
    "utf8",
  );
  const match = /BRAND_PROD_SERVER_PORT = (\d+);/u.exec(brand);
  assert.notEqual(match, null);
  assert.equal(DEFAULT_SERVER_PORT, match[1]);
  assert.notEqual(DEFAULT_SERVER_PORT, "38886");
});

void test("the updaters' pause names are the brand's, and differ from bb Local's", async () => {
  const brand = await readFile(
    path.join(repoRoot, "packages", "config", "src", "brand.fork.ts"),
    "utf8",
  );
  const value = (name) =>
    new RegExp(`${name} =\\s*"([^"]+)"`, "u").exec(brand)?.[1];
  assert.equal(
    UPDATE_PAUSE_STATE_FILE_NAME,
    value("BRAND_UPDATE_PAUSE_STATE_FILE_NAME"),
  );
  assert.equal(
    UPDATE_PAUSE_OPERATION_PREFIX,
    value("BRAND_UPDATE_PAUSE_OPERATION_PREFIX"),
  );
  assert.notEqual(UPDATE_PAUSE_STATE_FILE_NAME, "desktop-update.json");
  assert.ok(!"desktop-update-x".startsWith(UPDATE_PAUSE_OPERATION_PREFIX));
});

for (const file of [
  "update-local-desktop.fork.mjs",
  "update-local-vps.fork.mjs",
]) {
  void test(`${file} has no hard-coded official bb server port`, async () => {
    const source = await readFile(path.join(repoRoot, "scripts", file), "utf8");
    assert.doesNotMatch(source, /3888[67]/u);
  });
}
