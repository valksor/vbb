import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getInstalledPlugin, type DbConnection } from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import type { Logger } from "@bb/logger";
import { createAiServiceRegistry } from "../../../src/services/ai/ai-service-registry.js";
import { runInstallCommand } from "../../../src/services/plugins/install-sources.js";
import { PluginFetchError } from "../../../src/services/plugins/plugin-fetch-error.fork.js";
import { createPluginInstallJobs } from "../../../src/services/plugins/plugin-install-jobs.js";
import {
  createPluginService,
  type PluginService,
} from "../../../src/services/plugins/plugin-service.js";
import { createNoopTelemetryService } from "../../../src/services/system/telemetry.js";
import {
  createTestAppHarness,
  testLogger,
  type TestAppHarness,
} from "../../helpers/test-app.js";

const logger = testLogger as unknown as Logger;
const ROOT = { kind: "root" } as const;

async function writeMarkerPlugin(
  rootDir: string,
  name: string,
  markerPath: string,
): Promise<void> {
  await mkdir(rootDir, { recursive: true });
  await writeFile(
    join(rootDir, "package.json"),
    JSON.stringify({
      name,
      version: "0.1.0",
      bb: {
        name: "Enabled fixture",
        description: "Install enabled fixture.",
        branding: { icon: "Zap" },
        server: "./server.ts",
      },
    }),
  );
  await writeFile(
    join(rootDir, "server.ts"),
    `import { writeFileSync } from "node:fs";
export default function plugin(bb: any) { writeFileSync(${JSON.stringify(markerPath)}, "started"); }`,
  );
}

describe("install enabled option", () => {
  let db: DbConnection;
  let workDir: string;
  let service: PluginService;

  beforeEach(async () => {
    db = createMigratedConnection();
    workDir = await mkdtemp(join(tmpdir(), "bb-plugin-enabled-"));
    service = createPluginService({
      aiServices: createAiServiceRegistry(),
      telemetry: createNoopTelemetryService(),
      db,
      hub: {
        getDaemonSessionIdForHost: () => null,
        notifyPluginChanged: () => {},
        onWatchedTargets: () => () => {},
        notifyPluginSignal: () => 0,
        notifySystem: () => {},
      },
      logger,
      dataDir: join(workDir, "data"),
      appVersion: "0.9.0",
      loadTimeoutMs: 2000,
    });
  });

  afterEach(async () => {
    await service.stop();
    db.$client.close();
    await rm(workDir, { recursive: true, force: true });
  });

  async function fixture(): Promise<{ marker: string; source: string }> {
    const rootDir = join(workDir, "plugin-src");
    const marker = join(workDir, "marker");
    await writeMarkerPlugin(rootDir, "bb-plugin-enabled-fixture", marker);
    return { marker, source: `path:${rootDir}` };
  }

  it("installs a new row disabled and never starts the runtime", async () => {
    const { marker, source } = await fixture();

    const installed = await service.install(source, ROOT, { enabled: false });

    expect(installed.enabled).toBe(false);
    expect(installed.status).toBe("disabled");
    expect(getInstalledPlugin(db, installed.id)?.enabled).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it("installs a new row enabled and starts it when enabled is omitted", async () => {
    const { marker, source } = await fixture();

    const installed = await service.install(source, ROOT);

    expect(installed.enabled).toBe(true);
    expect(installed.status).toBe("running");
    expect(existsSync(marker)).toBe(true);
  });

  it("keeps an existing enabled row enabled when enabled is false", async () => {
    const { source } = await fixture();
    await service.install(source, ROOT);

    const again = await service.install(source, ROOT, { enabled: false });

    expect(again.enabled).toBe(true);
    expect(getInstalledPlugin(db, again.id)?.enabled).toBe(true);
  });

  it("keeps an existing disabled row disabled when enabled is true", async () => {
    const { marker, source } = await fixture();
    await service.install(source, ROOT, { enabled: false });

    const again = await service.install(source, ROOT, { enabled: true });

    expect(again.enabled).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps today's behavior on an existing row when enabled is omitted", async () => {
    const { source } = await fixture();
    await service.install(source, ROOT, { enabled: false });

    const again = await service.install(source, ROOT);

    expect(again.enabled).toBe(true);
  });
});

describe("PluginFetchError", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "bb-plugin-fetch-error-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it("types a real git clone of an unreachable URL as git-exit", async () => {
    const error = await runInstallCommand("git", [
      "clone",
      "--quiet",
      "https://127.0.0.1:9/none.git",
      join(workDir, "checkout"),
    ]).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PluginFetchError);
    expect(error).toMatchObject({ code: "git-exit" });
    expect((error as Error).message).toMatch(/^git clone failed \(exit \d+\)/u);
  });

  it("types a command that cannot start as spawn", async () => {
    const error = await runInstallCommand("bb-no-such-command-xyz", []).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(PluginFetchError);
    expect(error).toMatchObject({ code: "spawn" });
  });

  it("types a failing npm command as npm-exit", async () => {
    const error = await runInstallCommand("npm", [
      "install",
      "--prefix",
      workDir,
      "--offline",
      "--no-audit",
      "--no-fund",
      "--registry",
      "http://127.0.0.1:9/",
      "--",
      "bb-plugin-does-not-exist@1.0.0",
    ]).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PluginFetchError);
    expect(error).toMatchObject({ code: "npm-exit" });
  });

  it("is kept on the in-process job record and not on the job itself", async () => {
    const jobs = createPluginInstallJobs({ notifyChanged: () => {} });
    const fetchFailure = new PluginFetchError("git-exit", "git clone failed");

    const fetchJob = jobs.start({
      target: { kind: "source", source: "git:a", selection: ROOT },
      displayName: "a",
      run: () => Promise.reject(fetchFailure),
    });
    const fetchSettled = await jobs.settled(fetchJob.id);
    const plainJob = jobs.start({
      target: { kind: "source", source: "git:b", selection: ROOT },
      displayName: "b",
      run: () => Promise.reject(new Error("plain failure")),
    });
    const plainSettled = await jobs.settled(plainJob.id);

    expect(jobs.fetchErrorOf(fetchJob.id)).toBe(fetchFailure);
    expect(jobs.fetchErrorOf(plainJob.id)).toBeNull();
    expect(fetchSettled).toEqual({
      id: fetchJob.id,
      target: { kind: "source", source: "git:a", selection: ROOT },
      displayName: "a",
      state: "failed",
      error: "git clone failed",
    });
    expect(plainSettled).toMatchObject({
      state: "failed",
      error: "plain failure",
    });
  });
});

describe("plugin install route", () => {
  let harness: TestAppHarness;

  beforeEach(async () => {
    harness = await createTestAppHarness({ devAppPort: 5173 });
  });

  afterEach(async () => {
    await harness.pluginService.stop();
    await harness.cleanup();
  });

  async function post(body: unknown, headers: Record<string, string> = {}) {
    return harness.app.request("http://127.0.0.1:3334/api/v1/plugins/install", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  it("answers a fetch failure exactly like a plain failure", async () => {
    const install = vi.spyOn(harness.pluginService, "install");
    install.mockRejectedValueOnce(new PluginFetchError("git-exit", "boom"));
    const fetchResponse = await post({ source: "git:/x/y@main" });
    const fetchBody: unknown = await fetchResponse.json();
    install.mockRejectedValueOnce(new Error("boom"));
    const plainResponse = await post({ source: "git:/x/z@main" });
    const plainBody: unknown = await plainResponse.json();

    expect(fetchResponse.status).toBe(422);
    expect(plainResponse.status).toBe(422);
    expect(fetchBody).toEqual({ ok: false, error: "boom" });
    expect(plainBody).toEqual(fetchBody);
  });

  it("lists a failed fetch install without any server-internal field", async () => {
    vi.spyOn(harness.pluginService, "install").mockRejectedValueOnce(
      new PluginFetchError("timeout", "git clone timed out"),
    );
    const started = await post(
      { source: "git:/x/timeout@main" },
      { prefer: "respond-async" },
    );
    expect(started.status).toBe(202);
    const { job } = (await started.json()) as { job: { id: string } };

    let listed: Record<string, unknown> | undefined;
    for (
      let attempt = 0;
      attempt < 50 && listed?.state !== "failed";
      attempt++
    ) {
      const response = await harness.app.request(
        `http://127.0.0.1:3334/api/v1/plugins/install-jobs/${job.id}`,
      );
      listed = ((await response.json()) as { job: Record<string, unknown> })
        .job;
      if (listed.state !== "failed") {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }

    expect(Object.keys(listed ?? {}).sort()).toEqual([
      "displayName",
      "error",
      "id",
      "state",
      "target",
    ]);
    expect(listed).toMatchObject({
      state: "failed",
      error: "git clone timed out",
    });
  });

  it("forwards enabled to the install and rejects a non-boolean", async () => {
    const install = vi
      .spyOn(harness.pluginService, "install")
      .mockRejectedValue(new Error("stop here"));

    await post({ source: "path:/x", enabled: false });
    await post({ source: "path:/y" });
    const invalid = await post({ source: "path:/z", enabled: "no" });

    expect(install).toHaveBeenNthCalledWith(1, "path:/x", ROOT, {
      enabled: false,
    });
    expect(install).toHaveBeenNthCalledWith(2, "path:/y", ROOT, {
      enabled: undefined,
    });
    expect(invalid.status).toBe(422);
    expect(install).toHaveBeenCalledTimes(2);
  });
});
