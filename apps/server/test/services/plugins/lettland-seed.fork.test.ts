import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatLettlandSeedStatePath,
  readLettlandSeedState,
  writeLettlandSeedState,
  type LettlandSeedList,
} from "@bb/config/lettland-seed";
import {
  getInstalledPlugin,
  getPluginSettingsValues,
  listPluginSchedules,
  setPluginSettingsValues,
  upsertPluginSchedule,
  type DbConnection,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import type { Logger } from "@bb/logger";
import { createAiServiceRegistry } from "../../../src/services/ai/ai-service-registry.js";
import {
  LETTLAND_TRANSIENT_FAILURE_WINDOW_MS,
  loadLettlandSeedList,
  seedLettlandPlugins,
} from "../../../src/services/plugins/lettland-seed.fork.js";
import {
  createPluginService,
  type PluginService,
} from "../../../src/services/plugins/plugin-service.js";
import { pluginDirectory } from "../../../src/services/plugins/plugin-directory.js";
import { createNoopTelemetryService } from "../../../src/services/system/telemetry.js";
import { testLogger } from "../../helpers/test-app.js";

const logger = testLogger as unknown as Logger;
const run = promisify(execFile);
const UNREACHABLE_REPOSITORY = "https://127.0.0.1:9/none.git";
const DAY_MS = 24 * 60 * 60 * 1000;

async function git(cwd: string, args: string[]): Promise<string> {
  return (await run("git", args, { cwd })).stdout.trim();
}

describe("lettland seed", () => {
  let db: DbConnection;
  let workDir: string;
  let dataDir: string;
  let repoDir: string;
  let service: PluginService;
  let clock: number;
  let messages: { error: string[]; info: string[]; warn: string[] };

  const seedLogger = {
    error: (_context: unknown, message?: string) => {
      messages.error.push(String(message ?? _context));
    },
    info: (message: unknown) => {
      messages.info.push(String(message));
    },
    warn: (message: unknown) => {
      messages.warn.push(String(message));
    },
  };

  beforeEach(async () => {
    db = createMigratedConnection();
    workDir = await mkdtemp(join(tmpdir(), "bb-lettland-seed-"));
    dataDir = join(workDir, "data");
    repoDir = join(workDir, "collection");
    clock = Date.parse("2026-01-01T00:00:00.000Z");
    messages = { error: [], info: [], warn: [] };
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
      dataDir,
      appVersion: "0.9.0",
      loadTimeoutMs: 2000,
      stabilizationWindowMs: 0,
      bundledPlugins: [],
    });
    await mkdir(join(repoDir, ".bb"), { recursive: true });
    await git(repoDir, ["init", "-q", "-b", "master"]);
    await git(repoDir, ["config", "user.email", "test@example.com"]);
    await git(repoDir, ["config", "user.name", "Test"]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await service.stop();
    db.$client.close();
    await rm(workDir, { recursive: true, force: true });
  });

  async function commitCollection(
    plugins: Record<string, { engines?: string; version: string }>,
  ): Promise<string> {
    for (const [id, options] of Object.entries(plugins)) {
      const dir = join(repoDir, "plugins", id);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: `bb-plugin-${id}`,
          version: options.version,
          ...(options.engines === undefined
            ? {}
            : { engines: { bb: options.engines } }),
          bb: {
            name: `Seed ${id}`,
            description: "Seed fixture.",
            branding: { icon: "Zap" },
            server: "./server.ts",
          },
        }),
      );
      await writeFile(
        join(dir, "server.ts"),
        `import { writeFileSync } from "node:fs";
export default function plugin(bb: any) { bb.background.schedule("nightly", "0 0 * * *", async () => {}); writeFileSync(${JSON.stringify(join(workDir, `started-${id}`))}, ${JSON.stringify(options.version)}); }`,
      );
    }
    await writeFile(
      join(repoDir, ".bb", "plugins.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "collection",
        plugins: Object.keys(plugins).map((id) => ({
          name: id,
          source: `./plugins/${id}`,
        })),
      }),
    );
    await git(repoDir, ["add", "-A"]);
    await git(repoDir, ["commit", "-qm", "collection", "--allow-empty"]);
    return git(repoDir, ["rev-parse", "HEAD"]);
  }

  function list(plugins: string[]): LettlandSeedList {
    return { plugins, schemaVersion: 1, ref: "master" };
  }

  async function seed(
    seedList: LettlandSeedList,
    options: { repositoryUrl?: string; vbbVersion?: string } = {},
  ): Promise<void> {
    await seedLettlandPlugins({
      dataDir,
      db,
      list: seedList,
      logger: seedLogger,
      now: () => clock,
      plugins: service,
      repositoryUrl: options.repositoryUrl ?? repoDir,
      vbbVersion: options.vbbVersion ?? "1.0.0",
    });
  }

  const sourceAt = (sha: string) => `git:${repoDir}@${sha}`;
  const started = (id: string) => existsSync(join(workDir, `started-${id}`));
  const statePath = () => formatLettlandSeedStatePath(dataDir);

  it("moves a commit-pinned plugin to master without deleting stored data", async () => {
    const first = await commitCollection({ alpha: { version: "1.0.0" } });
    await service.install(sourceAt(first), { kind: "entry", name: "alpha" });
    setPluginSettingsValues(db, "alpha", { token: JSON.stringify("saved") });
    upsertPluginSchedule(db, {
      pluginId: "alpha",
      name: "nightly",
      cron: "0 0 * * *",
      nextRunAt: Date.now() + 60_000,
    });
    const secrets = pluginDirectory(dataDir, "alpha", "secrets");
    await mkdir(secrets, { recursive: true });
    await writeFile(join(secrets, "api-key"), "saved-secret");
    const second = await commitCollection({ alpha: { version: "2.0.0" } });

    await service.install(sourceAt("master"), { kind: "entry", name: "alpha" });

    expect(getInstalledPlugin(db, "alpha")).toMatchObject({
      source: sourceAt("master"),
      sourceGitRefKind: "branch",
      gitResolvedCommit: second,
      version: "2.0.0",
      enabled: true,
    });
    expect(getPluginSettingsValues(db, "alpha")).toEqual({
      token: JSON.stringify("saved"),
    });
    expect(listPluginSchedules(db, "alpha")).toHaveLength(1);
    expect(await readFile(join(secrets, "api-key"), "utf8")).toBe(
      "saved-secret",
    );
    expect(await readFile(join(workDir, "started-alpha"), "utf8")).toBe(
      "2.0.0",
    );
  });

  it("installs the latest master disabled without starting it", async () => {
    await commitCollection({ alpha: { version: "1.0.0" } });
    const latest = await commitCollection({ alpha: { version: "2.0.0" } });
    await seed(list(["alpha"]));
    expect(getInstalledPlugin(db, "alpha")).toMatchObject({
      enabled: false,
      source: sourceAt("master"),
      sourceGitRefKind: "branch",
      gitResolvedCommit: latest,
      version: "2.0.0",
    });
    expect(started("alpha")).toBe(false);
    const state = await readLettlandSeedState(dataDir);
    expect(state.installed.alpha?.sha).toBe(latest);
    expect(state.failed).toEqual({});
    expect(state.transientFailures).toEqual({});
  });

  it("refuses duplicate installs and source moves across repositories or subdirectories", async () => {
    const first = await commitCollection({ alpha: { version: "1.0.0" } });
    await service.install(sourceAt(first), { kind: "entry", name: "alpha" });
    await expect(
      service.install(sourceAt(first), { kind: "entry", name: "alpha" }),
    ).rejects.toThrow(/already installed/u);
    const alias = join(repoDir, "plugins/alias");
    await mkdir(alias, { recursive: true });
    for (const file of ["package.json", "server.ts"]) {
      await writeFile(
        join(alias, file),
        await readFile(join(repoDir, "plugins/alpha", file)),
      );
    }
    await git(repoDir, ["add", "-A"]);
    await git(repoDir, ["commit", "-qm", "add alternate directory"]);
    await expect(
      service.install(sourceAt("master"), {
        kind: "subdirectory",
        path: "plugins/alias",
      }),
    ).rejects.toThrow(/already installed from/u);
    const other = join(workDir, "other");
    await mkdir(other, { recursive: true });
    await git(other, ["init", "-q", "-b", "master"]);
    await git(other, ["config", "user.email", "test@example.com"]);
    await git(other, ["config", "user.name", "Test"]);
    for (const file of ["package.json", "server.ts"]) {
      await writeFile(join(other, file), await readFile(join(alias, file)));
    }
    await git(other, ["add", "-A"]);
    await git(other, ["commit", "-qm", "other repository"]);
    await expect(
      service.install(`git:${other}@master`, { kind: "root" }),
    ).rejects.toThrow(/already installed from/u);
    expect(getInstalledPlugin(db, "alpha")?.source).toBe(sourceAt(first));
  });

  it.each([true, false])(
    "migrates a legacy pin with enabled=%s and keeps stored settings",
    async (enabled) => {
      const first = await commitCollection({ alpha: { version: "1.0.0" } });
      await service.install(
        sourceAt(first),
        { kind: "entry", name: "alpha" },
        { enabled },
      );
      setPluginSettingsValues(db, "alpha", { token: JSON.stringify("saved") });
      await writeLettlandSeedState(dataDir, {
        schemaVersion: 1,
        installed: { alpha: { at: new Date(clock).toISOString(), sha: first } },
        failed: {},
        transientFailures: {},
        bumping: {},
      });
      const latest = await commitCollection({ alpha: { version: "2.0.0" } });
      const remove = vi.spyOn(service, "remove");
      await seed(list(["alpha"]));
      expect(getInstalledPlugin(db, "alpha")).toMatchObject({
        source: sourceAt("master"),
        gitResolvedCommit: latest,
        enabled,
      });
      expect(getPluginSettingsValues(db, "alpha")).toEqual({
        token: JSON.stringify("saved"),
      });
      expect(remove).not.toHaveBeenCalled();
      expect((await readLettlandSeedState(dataDir)).installed.alpha?.sha).toBe(
        latest,
      );
    },
  );

  it("detects and applies the next master update after migrating a pin", async () => {
    const first = await commitCollection({ alpha: { version: "1.0.0" } });
    await service.install(
      sourceAt(first),
      { kind: "entry", name: "alpha" },
      { enabled: false },
    );
    await seed(list(["alpha"]));
    const latest = await commitCollection({ alpha: { version: "2.0.0" } });
    expect(await service.checkForUpdates("alpha")).toMatchObject([
      {
        id: "alpha",
        outcome: "update-available",
        candidate: { version: latest },
      },
    ]);
    await service.applyUpdate("alpha");
    expect(getInstalledPlugin(db, "alpha")).toMatchObject({
      source: sourceAt("master"),
      gitResolvedCommit: latest,
      enabled: false,
    });
  });

  it("keeps master installs unchanged on restart and respects a later removal", async () => {
    await commitCollection({ alpha: { version: "1.0.0" } });
    await seed(list(["alpha"]));
    await service.setEnabled("alpha", true);
    const install = vi.spyOn(service, "install");
    await seed(list(["alpha"]));
    expect(install).not.toHaveBeenCalled();
    expect(getInstalledPlugin(db, "alpha")?.enabled).toBe(true);
    await service.remove("alpha");
    await seed(list(["alpha"]));
    expect(install).not.toHaveBeenCalled();
    expect(getInstalledPlugin(db, "alpha")).toBeUndefined();
  });

  it("does not replace another source or reseed it after removal", async () => {
    const first = await commitCollection({ alpha: { version: "1.0.0" } });
    await git(repoDir, ["branch", "custom", first]);
    await service.install(sourceAt("custom"), { kind: "entry", name: "alpha" });
    const install = vi.spyOn(service, "install");
    await seed(list(["alpha"]));
    expect(install).not.toHaveBeenCalled();
    expect(getInstalledPlugin(db, "alpha")?.source).toBe(sourceAt("custom"));
    await service.remove("alpha");
    await seed(list(["alpha"]));
    expect(install).not.toHaveBeenCalled();
  });

  it("keeps the old pin and data when the master plugin is incompatible, then retries", async () => {
    const first = await commitCollection({ alpha: { version: "1.0.0" } });
    await service.install(sourceAt(first), { kind: "entry", name: "alpha" });
    setPluginSettingsValues(db, "alpha", { token: JSON.stringify("saved") });
    await commitCollection({
      alpha: { engines: ">=99.0.0", version: "2.0.0" },
    });
    await seed(list(["alpha"]));
    expect(getInstalledPlugin(db, "alpha")).toMatchObject({
      source: sourceAt(first),
      enabled: true,
    });
    expect(getPluginSettingsValues(db, "alpha")).toEqual({
      token: JSON.stringify("saved"),
    });
    expect((await readLettlandSeedState(dataDir)).failed.alpha?.reason).toMatch(
      /requires bb/u,
    );
    await commitCollection({ alpha: { version: "3.0.0" } });
    await seed(list(["alpha"]));
    expect(getInstalledPlugin(db, "alpha")).toMatchObject({
      source: sourceAt("master"),
      version: "3.0.0",
    });
    expect((await readLettlandSeedState(dataDir)).failed).toEqual({});
  });

  it("rolls back a ref change when the new factory fails to start", async () => {
    const first = await commitCollection({ alpha: { version: "1.0.0" } });
    await service.install(sourceAt(first), { kind: "entry", name: "alpha" });
    setPluginSettingsValues(db, "alpha", { token: JSON.stringify("saved") });
    await commitCollection({ alpha: { version: "2.0.0" } });
    await writeFile(
      join(repoDir, "plugins/alpha/server.ts"),
      'export default function plugin() { throw new Error("candidate failed"); }',
    );
    await git(repoDir, ["add", "-A"]);
    await git(repoDir, ["commit", "-qm", "fail to start"]);
    await expect(
      service.install(sourceAt("master"), { kind: "entry", name: "alpha" }),
    ).rejects.toThrow(/candidate failed/u);
    expect(getInstalledPlugin(db, "alpha")).toMatchObject({
      source: sourceAt(first),
      version: "1.0.0",
      enabled: true,
    });
    expect(getPluginSettingsValues(db, "alpha")).toEqual({
      token: JSON.stringify("saved"),
    });
    expect(service.list().find((plugin) => plugin.id === "alpha")?.status).toBe(
      "running",
    );
    expect(await readFile(join(workDir, "started-alpha"), "utf8")).toBe(
      "1.0.0",
    );
  });

  it("recovers an interrupted legacy remove/install using master and the saved enabled state", async () => {
    const first = await commitCollection({ alpha: { version: "1.0.0" } });
    await writeLettlandSeedState(dataDir, {
      schemaVersion: 1,
      installed: { alpha: { at: new Date(clock).toISOString(), sha: first } },
      failed: {
        alpha: {
          at: new Date(clock).toISOString(),
          reason: "interrupted",
          vbbVersion: "1.0.0",
        },
      },
      transientFailures: {},
      bumping: {
        alpha: {
          at: new Date(clock).toISOString(),
          previousEnabled: true,
          previousSha: first,
        },
      },
    });
    const latest = await commitCollection({ alpha: { version: "2.0.0" } });
    await seed(list(["alpha"]));
    expect(getInstalledPlugin(db, "alpha")).toMatchObject({
      source: sourceAt("master"),
      gitResolvedCommit: latest,
      enabled: true,
    });
    const state = await readLettlandSeedState(dataDir);
    expect(state.bumping).toEqual({});
    expect(state.failed).toEqual({});
    expect(state.installed.alpha?.sha).toBe(latest);
  });

  it("keeps an existing pin and its data when fetching master fails, then migrates after recovery", async () => {
    const first = await commitCollection({ alpha: { version: "1.0.0" } });
    await service.install(sourceAt(first), { kind: "entry", name: "alpha" });
    setPluginSettingsValues(db, "alpha", { token: JSON.stringify("saved") });
    const latest = await commitCollection({ alpha: { version: "2.0.0" } });
    const offline = `${repoDir}-offline`;
    await rename(repoDir, offline);
    await seed(list(["alpha"]));
    expect(getInstalledPlugin(db, "alpha")).toMatchObject({
      source: sourceAt(first),
      version: "1.0.0",
      enabled: true,
    });
    expect(getPluginSettingsValues(db, "alpha")).toEqual({
      token: JSON.stringify("saved"),
    });
    expect(await readFile(join(workDir, "started-alpha"), "utf8")).toBe(
      "1.0.0",
    );
    await rename(offline, repoDir);
    await seed(list(["alpha"]));
    expect(getInstalledPlugin(db, "alpha")).toMatchObject({
      source: sourceAt("master"),
      gitResolvedCommit: latest,
      enabled: true,
    });
    const state = await readLettlandSeedState(dataDir);
    expect(state.failed).toEqual({});
    expect(state.transientFailures).toEqual({});
  });

  describe("fetch failures", () => {
    it("counts a failed git clone as transient, retries it, and resets the counter on success", async () => {
      const sha = await commitCollection({ alpha: { version: "1.0.0" } });
      const install = vi.spyOn(service, "install");

      await seed(list(["alpha"]), {
        repositoryUrl: UNREACHABLE_REPOSITORY,
      });

      let state = await readLettlandSeedState(dataDir);
      expect(state.transientFailures.alpha?.count).toBe(1);
      expect(state.installed).toEqual({});
      expect(state.failed).toEqual({});

      await seed(list(["alpha"]), {
        repositoryUrl: UNREACHABLE_REPOSITORY,
      });

      state = await readLettlandSeedState(dataDir);
      expect(state.transientFailures.alpha?.count).toBe(2);
      expect(state.transientFailures.alpha?.firstAt).toBe(
        "2026-01-01T00:00:00.000Z",
      );
      expect(install).toHaveBeenCalledTimes(2);

      await seed(list(["alpha"]));

      state = await readLettlandSeedState(dataDir);
      expect(state.transientFailures).toEqual({});
      expect(state.installed.alpha?.sha).toBe(sha);
      expect(getInstalledPlugin(db, "alpha")?.enabled).toBe(false);
    });

    it("keeps retrying after five failures inside seven days", async () => {
      await commitCollection({ alpha: { version: "1.0.0" } });
      const install = vi.spyOn(service, "install");

      for (let attempt = 0; attempt < 6; attempt++) {
        clock += DAY_MS;
        await seed(list(["alpha"]), {
          repositoryUrl: UNREACHABLE_REPOSITORY,
        });
      }

      const state = await readLettlandSeedState(dataDir);
      expect(state.transientFailures.alpha?.count).toBe(6);
      expect(state.failed).toEqual({});
      expect(install).toHaveBeenCalledTimes(6);
    });

    it("records failed after five failures spanning seven days, until the vbb version changes", async () => {
      await commitCollection({ alpha: { version: "1.0.0" } });
      const install = vi.spyOn(service, "install");
      const target = list(["alpha"]);
      const unreachable = { repositoryUrl: UNREACHABLE_REPOSITORY };

      for (let attempt = 0; attempt < 4; attempt++) {
        await seed(target, unreachable);
      }
      clock += LETTLAND_TRANSIENT_FAILURE_WINDOW_MS;
      await seed(target, unreachable);

      let state = await readLettlandSeedState(dataDir);
      expect(state.failed.alpha).toMatchObject({ vbbVersion: "1.0.0" });
      expect(state.transientFailures).toEqual({});
      expect(install).toHaveBeenCalledTimes(5);

      messages.warn.length = 0;
      await seed(target, unreachable);

      expect(install).toHaveBeenCalledTimes(5);
      expect(
        messages.warn.filter((line) =>
          line.startsWith("lettland plugin alpha not installed:"),
        ),
      ).toHaveLength(1);

      await seed(target, { ...unreachable, vbbVersion: "1.0.1" });

      expect(install).toHaveBeenCalledTimes(6);
      state = await readLettlandSeedState(dataDir);
      expect(state.failed.alpha).toBeUndefined();
      expect(state.transientFailures.alpha?.count).toBe(1);
    });
  });

  it("records an incompatible plugin as failed and retries it only after a version change", async () => {
    await commitCollection({
      alpha: { engines: ">=99.0.0", version: "1.0.0" },
    });
    const install = vi.spyOn(service, "install");

    await seed(list(["alpha"]));

    const state = await readLettlandSeedState(dataDir);
    expect(state.failed.alpha).toMatchObject({ vbbVersion: "1.0.0" });
    expect(state.failed.alpha?.reason).toMatch(/requires bb/u);
    expect(state.transientFailures).toEqual({});
    expect(getInstalledPlugin(db, "alpha")).toBeUndefined();
    expect(install).toHaveBeenCalledTimes(1);
    const logged = messages.warn.filter((line) =>
      line.startsWith("lettland plugin alpha not installed:"),
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(
      `see ${statePath().replace(process.env.HOME ?? "", "~")}`,
    );

    await seed(list(["alpha"]));
    expect(install).toHaveBeenCalledTimes(1);

    await seed(list(["alpha"]), { vbbVersion: "1.1.0" });
    expect(install).toHaveBeenCalledTimes(2);
    expect(
      (await readLettlandSeedState(dataDir)).failed.alpha?.vbbVersion,
    ).toBe("1.1.0");
  });

  it("records a plugin missing from the lettland manifest as failed without retrying every start", async () => {
    const sha = await commitCollection({ alpha: { version: "1.0.0" } });
    const install = vi.spyOn(service, "install");

    await seed(list(["alpha", "ghost"]));
    await seed(list(["alpha", "ghost"]));

    const state = await readLettlandSeedState(dataDir);
    expect(state.failed.ghost?.reason).toMatch(/no plugin "ghost"/u);
    expect(state.installed.alpha?.sha).toBe(sha);
    expect(install).toHaveBeenCalledTimes(2);
  });

  it("writes the record without reinstalling when the plugin appeared between install and record", async () => {
    const sha = await commitCollection({ alpha: { version: "1.0.0" } });
    await service.install(
      sourceAt("master"),
      { kind: "entry", name: "alpha" },
      { enabled: false },
    );
    expect(existsSync(statePath())).toBe(false);
    const install = vi.spyOn(service, "install");

    await seed(list(["alpha"]));

    expect(install).not.toHaveBeenCalled();
    expect((await readLettlandSeedState(dataDir)).installed.alpha?.sha).toBe(
      sha,
    );
    expect(getInstalledPlugin(db, "alpha")?.enabled).toBe(false);
  });

  it("skips seeding loudly and leaves a malformed state file unchanged", async () => {
    await commitCollection({ alpha: { version: "1.0.0" } });
    await mkdir(join(dataDir, "vbb"), { recursive: true });
    await writeFile(statePath(), '{"schemaVersion": 1, "installed": []}');
    const install = vi.spyOn(service, "install");

    await seed(list(["alpha"]));

    expect(install).not.toHaveBeenCalled();
    expect(getInstalledPlugin(db, "alpha")).toBeUndefined();
    expect(await readFile(statePath(), "utf8")).toBe(
      '{"schemaVersion": 1, "installed": []}',
    );
    expect(messages.error).toHaveLength(1);
    expect(messages.error[0]).toContain("lettland plugin seeding skipped");
  });

  it("reads the master list shipped in the repository", async () => {
    const shipped = await loadLettlandSeedList(
      join(
        import.meta.dirname,
        "../../../../../plugins/lettland-seed.fork.json",
      ),
    );

    expect(shipped.plugins).toContain("tasks-fork");
    expect(shipped.ref).toBe("master");
  });
});
