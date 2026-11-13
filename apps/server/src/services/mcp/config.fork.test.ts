import {
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
  chmod,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readMcpConfigText, writeMcpConfigText } from "./config.js";

const dirs: string[] = [];
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), "bb-mcp-config-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("MCP config editor persistence", () => {
  it("creates the missing starter and preserves exact text and permissions", async () => {
    const dir = await directory();
    const path = join(dir, "mcp.json");
    const initial = await readMcpConfigText(dir);
    expect(initial.sha256).toBeNull();
    expect(await writeMcpConfigText(dir, initial.text, null)).toMatchObject({
      outcome: "written",
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await chmod(path, 0o640);
    const current = await readMcpConfigText(dir);
    const text =
      '{\r\n  "mcpServers": {"sample": {"command": "echo", "args": ["a b"], "env": {"A": "x y"}}}\r\n}\r\n';
    expect(await writeMcpConfigText(dir, text, current.sha256)).toMatchObject({
      outcome: "written",
    });
    expect(await readFile(path, "utf8")).toBe(text);
    expect(await readMcpConfigText(dir)).toMatchObject({
      text,
      validationError: null,
    });
    expect((await stat(path)).mode & 0o777).toBe(0o640);
  });

  it("loads malformed content and rejects invalid replacements without changing it", async () => {
    const dir = await directory();
    const path = join(dir, "mcp.json");
    await writeFile(path, "{");
    const current = await readMcpConfigText(dir);
    expect(current.text).toBe("{");
    expect(current.validationError).toBeTruthy();
    for (const text of [
      "{",
      '{"mcpServers":{},"mcpServers":{}}',
      '{"unknown":true}',
      '{"mcpServers":{"bad":{}}}',
    ]) {
      expect(await writeMcpConfigText(dir, text, current.sha256)).toMatchObject(
        { outcome: "invalid" },
      );
      expect(await readFile(path, "utf8")).toBe("{");
    }
    expect(
      await writeMcpConfigText(dir, '{"mcpServers":{}}', current.sha256),
    ).toMatchObject({ outcome: "written" });
  });

  it("rejects creation, change, and deletion conflicts", async () => {
    const dir = await directory();
    const path = join(dir, "mcp.json");
    const text = '{"mcpServers":{}}';
    await writeFile(path, text);
    expect(await writeMcpConfigText(dir, text, null)).toMatchObject({
      outcome: "conflict",
    });
    const current = await readMcpConfigText(dir);
    await writeFile(path, `${text}\n`);
    expect(await writeMcpConfigText(dir, text, current.sha256)).toMatchObject({
      outcome: "conflict",
    });
    await rm(path);
    expect(await writeMcpConfigText(dir, text, current.sha256)).toMatchObject({
      outcome: "conflict",
    });
    await expect(readFile(path)).rejects.toThrow();
  });

  it("does not treat a read failure as a missing file", async () => {
    const dir = await directory();
    await mkdir(join(dir, "mcp.json"));
    await expect(readMcpConfigText(dir)).rejects.toThrow();
  });

  it("repairs malformed UTF-8 using the revision of the original bytes", async () => {
    const dir = await directory();
    const path = join(dir, "mcp.json");
    await writeFile(path, Buffer.from([0x7b, 0xff]));
    const current = await readMcpConfigText(dir);
    expect(current.validationError).toBeTruthy();
    const text = '{"mcpServers":{}}';
    expect(await writeMcpConfigText(dir, text, current.sha256)).toMatchObject({
      outcome: "written",
    });
    expect(await readFile(path, "utf8")).toBe(text);
  });
});
