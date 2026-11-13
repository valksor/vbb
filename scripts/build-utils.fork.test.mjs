import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { esmEntryPlugin } from "./build-utils.mjs";

const workspaceRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

async function bundleJsoncParserUser(plugins) {
  const result = await build({
    bundle: true,
    format: "esm",
    logLevel: "silent",
    platform: "node",
    plugins,
    stdin: {
      contents: [
        'import { parse } from "jsonc-parser";',
        'export const parsed = parse(\'{"servers": {"a": 1}, // note\\n}\');',
      ].join("\n"),
      loader: "ts",
      resolveDir: path.join(workspaceRoot, "packages", "config", "src"),
    },
    write: false,
  });
  return result.outputFiles[0].text;
}

void test("bundles jsonc-parser so it runs without its UMD sibling modules", async () => {
  const code = await bundleJsoncParserUser([esmEntryPlugin()]);
  assert.doesNotMatch(code, /require\w*\("\.\/impl\//u);
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  );
  assert.deepEqual(module.parsed, { servers: { a: 1 } });
});

void test("the default jsonc-parser entry leaves runtime requires for its UMD sibling modules", async () => {
  const code = await bundleJsoncParserUser([]);
  assert.match(code, /require\w*\("\.\/impl\/format"\)/u);
});
