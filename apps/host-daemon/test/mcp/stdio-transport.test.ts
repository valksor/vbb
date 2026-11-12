import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createMcpStdioTransport } from "../../src/mcp/stdio-transport.js";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

describe("createMcpStdioTransport", () => {
  it("starts children with only the supplied environment", async () => {
    const transport = createMcpStdioTransport({
      args: [
        "-e",
        'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:1,result:{environment:process.env}})+"\\n")',
      ],
      command: process.execPath,
      cwd: process.cwd(),
      env: { FIXTURE_VALUE: "present" },
    });
    const environment = await new Promise<Record<string, string>>((resolve) => {
      transport.onmessage = (message) => {
        if (!("result" in message)) return;
        const parsed = z.object({ environment: z.record(z.string(), z.string()) }).safeParse(message.result);
        if (parsed.success) resolve(parsed.data.environment);
      };
      void transport.start();
    });
    await transport.close();
    expect(environment.FIXTURE_VALUE).toBe("present");
    expect(environment.PATH).toBeUndefined();
    expect(environment.HOME).toBeUndefined();
    expect(Object.keys(environment).sort()).toEqual(
      ["FIXTURE_VALUE", ...(process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : [])].sort(),
    );
  });

  it("reaps a child that ignores SIGTERM before close resolves", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-mcp-stdio-"));
    paths.push(directory);
    const pidPath = join(directory, "child.pid");
    const transport = createMcpStdioTransport({
      args: ["-e", 'require("node:fs").writeFileSync(process.env.PID_PATH, String(process.pid)); process.on("SIGTERM", () => {}); setInterval(() => {}, 1_000)'],
      command: process.execPath,
      cwd: process.cwd(),
      env: { PID_PATH: pidPath },
    });
    await transport.start();
    const pid = Number(await waitForFile(pidPath));
    await transport.close();
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

async function waitForFile(path: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      return await readFile(path, "utf8");
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error("Fixture child did not write its process identifier");
}
