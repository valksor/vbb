import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  resolveLettlandSeedListPath,
  seedLettlandPlugins,
} from "../../../src/services/plugins/lettland-seed.fork.js";
import {
  createPluginService,
  type PluginService,
} from "../../../src/services/plugins/plugin-service.js";
import { pluginSecretsDir } from "../../../src/services/plugins/plugin-settings.js";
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
      bundledPlugins: [],
    });
    await mkdir(join(repoDir, ".bb"), { recursive: true });
    await git(repoDir, ["init", "-q", "-b", "main"]);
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
export default function plugin(bb: any) { writeFileSync(${JSON.stringify(join(workDir, `started-${id}`))}, ${JSON.stringify(options.version)}); }`,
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

  function list(sha: string, plugins: string[]): LettlandSeedList {
    return { plugins, schemaVersion: 1, sha };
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

  it("installs a missing plugin disabled at the pinned SHA without starting it", async () => {
    const sha = await commitCollection({
      alpha: { version: "1.0.0" },
      beta: { version: "1.0.0" },
    });

    await seed(list(sha, ["alpha", "beta"]));

    for (const id of ["alpha", "beta"]) {
      const row = getInstalledPlugin(db, id);
      expect(row?.enabled).toBe(false);
      expect(row?.source).toBe(sourceAt(sha));
      expect(row?.gitResolvedCommit).toBe(sha);
      expect(started(id)).toBe(false);
    }
    const state = await readLettlandSeedState(dataDir);
    expect(Object.keys(state.installed).sort()).toEqual(["alpha", "beta"]);
    expect(state.installed.alpha?.sha).toBe(sha);
    expect(state.failed).toEqual({});
    expect(state.transientFailures).toEqual({});
  });

  it("writes a record for a plugin that is already present and respects a later removal", async () => {
    const sha = await commitCollection({ alpha: { version: "1.0.0" } });
    await service.install(sourceAt(sha), { kind: "entry", name: "alpha" });
    const install = vi.spyOn(service, "install");

    await seed(list(sha, ["alpha"]));

    expect(install).not.toHaveBeenCalled();
    expect(getInstalledPlugin(db, "alpha")?.enabled).toBe(true);
    expect((await readLettlandSeedState(dataDir)).installed.alpha?.sha).toBe(
      sha,
    );

    await service.remove("alpha");
    await seed(list(sha, ["alpha"]));

    expect(install).not.toHaveBeenCalled();
    expect(getInstalledPlugin(db, "alpha")).toBeUndefined();
  });

  it("keeps an enabled plugin enabled across a restart", async () => {
    const sha = await commitCollection({ alpha: { version: "1.0.0" } });
    await seed(list(sha, ["alpha"]));
    await service.setEnabled("alpha", true);
    const install = vi.spyOn(service, "install");

    await seed(list(sha, ["alpha"]));

    expect(install).not.toHaveBeenCalled();
    expect(getInstalledPlugin(db, "alpha")?.enabled).toBe(true);
  });

  it("reinstalls at a bumped SHA keeping the enabled state, and leaves removed or moved plugins alone", async () => {
    const first = await commitCollection({
      alpha: { version: "1.0.0" },
      beta: { version: "1.0.0" },
      gamma: { version: "1.0.0" },
      delta: { version: "1.0.0" },
    });
    await seed(list(first, ["alpha", "beta", "gamma", "delta"]));
    await service.setEnabled("alpha", true);
    await service.remove("gamma");
    await service.remove("delta");
    const movedRoot = join(workDir, "moved-delta");
    await mkdir(movedRoot, { recursive: true });
    await writeFile(
      join(movedRoot, "package.json"),
      JSON.stringify({
        name: "bb-plugin-delta",
        version: "9.0.0",
        bb: {
          name: "Moved delta",
          description: "Moved.",
          branding: { icon: "Zap" },
          server: "./server.ts",
        },
      }),
    );
    await writeFile(
      join(movedRoot, "server.ts"),
      "export default function plugin(bb: any) { bb.log.info('moved'); }",
    );
    await service.install(
      `path:${movedRoot}`,
      { kind: "root" },
      { enabled: false },
    );
    const second = await commitCollection({
      alpha: { version: "2.0.0" },
      beta: { version: "2.0.0" },
      gamma: { version: "2.0.0" },
      delta: { version: "2.0.0" },
    });

    await seed(list(second, ["alpha", "beta", "gamma", "delta"]));

    const alpha = getInstalledPlugin(db, "alpha");
    expect(alpha?.source).toBe(sourceAt(second));
    expect(alpha?.version).toBe("2.0.0");
    expect(alpha?.enabled).toBe(true);
    const beta = getInstalledPlugin(db, "beta");
    expect(beta?.source).toBe(sourceAt(second));
    expect(beta?.enabled).toBe(false);
    expect(getInstalledPlugin(db, "gamma")).toBeUndefined();
    expect(getInstalledPlugin(db, "delta")?.source).toBe(`path:${movedRoot}`);
    const state = await readLettlandSeedState(dataDir);
    expect(state.installed.alpha?.sha).toBe(second);
    expect(state.installed.beta?.sha).toBe(second);
    expect(state.installed.gamma?.sha).toBe(first);
  });

  describe("a bump with stored plugin data", () => {
    const stores = {
      settings: () =>
        setPluginSettingsValues(db, "alpha", { token: JSON.stringify("x") }),
      secret: async () => {
        const dir = pluginSecretsDir(dataDir, "alpha");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "api-key"), "secret");
      },
      schedule: () =>
        upsertPluginSchedule(db, {
          pluginId: "alpha",
          name: "nightly",
          cron: "0 0 * * *",
          nextRunAt: Date.now() + 60_000,
        }),
    };

    it("reinstalls at the new SHA, keeping the enabled state, when nothing is stored", async () => {
      const first = await commitCollection({ alpha: { version: "1.0.0" } });
      await seed(list(first, ["alpha"]));
      await service.setEnabled("alpha", true);
      const second = await commitCollection({ alpha: { version: "2.0.0" } });

      await seed(list(second, ["alpha"]));

      const alpha = getInstalledPlugin(db, "alpha");
      expect(alpha?.source).toBe(sourceAt(second));
      expect(alpha?.enabled).toBe(true);
      expect((await readLettlandSeedState(dataDir)).installed.alpha?.sha).toBe(
        second,
      );
      expect(
        messages.warn.filter((line) => line.includes("reviewed update")),
      ).toEqual([]);
    });

    it.each(Object.keys(stores) as (keyof typeof stores)[])(
      "keeps the plugin on the older commit and logs once when it has %s",
      async (kind) => {
        const first = await commitCollection({ alpha: { version: "1.0.0" } });
        await seed(list(first, ["alpha"]));
        await service.setEnabled("alpha", true);
        await stores[kind]();
        const second = await commitCollection({ alpha: { version: "2.0.0" } });
        const remove = vi.spyOn(service, "remove");
        const install = vi.spyOn(service, "install");
        messages.warn.length = 0;

        await seed(list(second, ["alpha"]));

        expect(remove).not.toHaveBeenCalled();
        expect(install).not.toHaveBeenCalled();
        const alpha = getInstalledPlugin(db, "alpha");
        expect(alpha?.source).toBe(sourceAt(first));
        expect(alpha?.enabled).toBe(true);
        expect(
          (await readLettlandSeedState(dataDir)).installed.alpha?.sha,
        ).toBe(first);
        expect(
          messages.warn.filter((line) => line.includes("reviewed update")),
        ).toEqual([
          `lettland plugin alpha has a reviewed update (${second.slice(0, 12)}); it stays on the older commit because updating removes its settings, secrets, and schedules.`,
        ]);
      },
    );

    it("restores the older commit and its enabled state when the new commit cannot install", async () => {
      const first = await commitCollection({ alpha: { version: "1.0.0" } });
      await seed(list(first, ["alpha"]));
      await service.setEnabled("alpha", true);
      const second = await commitCollection({
        alpha: { engines: ">=99.0.0", version: "2.0.0" },
      });

      await seed(list(second, ["alpha"]));

      const alpha = getInstalledPlugin(db, "alpha");
      expect(alpha?.source).toBe(sourceAt(first));
      expect(alpha?.enabled).toBe(true);
      const state = await readLettlandSeedState(dataDir);
      expect(state.installed.alpha?.sha).toBe(first);
      expect(state.failed.alpha).toMatchObject({ vbbVersion: "1.0.0" });

      const install = vi.spyOn(service, "install");
      await seed(list(second, ["alpha"]));
      expect(install).not.toHaveBeenCalled();
    });
  });

  describe("an interrupted or unreachable bump", () => {
    const UNFETCHABLE_SHA = "0".repeat(40);

    it("leaves the plugin and its enabled state unchanged when the new commit cannot be fetched", async () => {
      const first = await commitCollection({ alpha: { version: "1.0.0" } });
      await seed(list(first, ["alpha"]));
      await service.setEnabled("alpha", true);
      const remove = vi.spyOn(service, "remove");
      const install = vi.spyOn(service, "install");

      await seed(list(UNFETCHABLE_SHA, ["alpha"]));

      expect(remove).not.toHaveBeenCalled();
      expect(install).not.toHaveBeenCalled();
      const alpha = getInstalledPlugin(db, "alpha");
      expect(alpha?.source).toBe(sourceAt(first));
      expect(alpha?.enabled).toBe(true);
      const state = await readLettlandSeedState(dataDir);
      expect(state.installed.alpha?.sha).toBe(first);
      expect(state.bumping).toEqual({});
      expect(state.transientFailures.alpha?.count).toBe(1);
      expect(
        messages.warn.filter((line) => line.includes("could not be fetched")),
      ).toHaveLength(1);
    });

    it("bumps once the new commit can be fetched again", async () => {
      const first = await commitCollection({ alpha: { version: "1.0.0" } });
      await seed(list(first, ["alpha"]));
      await service.setEnabled("alpha", true);
      const second = await commitCollection({ alpha: { version: "2.0.0" } });
      const offline = async () => {
        throw new Error("network is unreachable");
      };

      await seedLettlandPlugins({
        dataDir,
        db,
        fetchCommit: offline,
        list: list(second, ["alpha"]),
        logger: seedLogger,
        now: () => clock,
        plugins: service,
        repositoryUrl: repoDir,
        vbbVersion: "1.0.0",
      });
      expect(getInstalledPlugin(db, "alpha")?.source).toBe(sourceAt(first));

      await seed(list(second, ["alpha"]));

      const alpha = getInstalledPlugin(db, "alpha");
      expect(alpha?.source).toBe(sourceAt(second));
      expect(alpha?.enabled).toBe(true);
      const state = await readLettlandSeedState(dataDir);
      expect(state.transientFailures).toEqual({});
      expect(state.bumping).toEqual({});
    });

    it("writes the bumping entry before it removes the plugin", async () => {
      const first = await commitCollection({ alpha: { version: "1.0.0" } });
      await seed(list(first, ["alpha"]));
      await service.setEnabled("alpha", true);
      const second = await commitCollection({ alpha: { version: "2.0.0" } });
      let seenDuringRemove: unknown;
      const originalRemove = service.remove.bind(service);
      vi.spyOn(service, "remove").mockImplementation(async (id) => {
        seenDuringRemove = (await readLettlandSeedState(dataDir)).bumping[id];
        return originalRemove(id);
      });

      await seed(list(second, ["alpha"]));

      expect(seenDuringRemove).toMatchObject({
        previousEnabled: true,
        previousSha: first,
      });
      expect((await readLettlandSeedState(dataDir)).bumping).toEqual({});
    });

    it("reinstalls with the recorded enabled state after a crash between remove and install", async () => {
      const first = await commitCollection({ alpha: { version: "1.0.0" } });
      await seed(list(first, ["alpha"]));
      await service.setEnabled("alpha", true);
      const second = await commitCollection({ alpha: { version: "2.0.0" } });
      const state = await readLettlandSeedState(dataDir);
      await writeLettlandSeedState(dataDir, {
        ...state,
        bumping: {
          alpha: {
            at: "2026-01-01T00:00:00.000Z",
            previousEnabled: true,
            previousSha: first,
          },
        },
      });
      await service.remove("alpha");
      expect(getInstalledPlugin(db, "alpha")).toBeUndefined();

      await seed(list(second, ["alpha"]));

      const alpha = getInstalledPlugin(db, "alpha");
      expect(alpha?.source).toBe(sourceAt(second));
      expect(alpha?.enabled).toBe(true);
      const after = await readLettlandSeedState(dataDir);
      expect(after.bumping).toEqual({});
      expect(after.installed.alpha?.sha).toBe(second);
    });

    it("retries an interrupted bump on every start, whatever the failed record says for this version", async () => {
      const first = await commitCollection({ alpha: { version: "1.0.0" } });
      await seed(list(first, ["alpha"]));
      await service.setEnabled("alpha", true);
      const second = await commitCollection({ alpha: { version: "2.0.0" } });
      const state = await readLettlandSeedState(dataDir);
      await writeLettlandSeedState(dataDir, {
        ...state,
        bumping: {
          alpha: {
            at: "2026-01-01T00:00:00.000Z",
            previousEnabled: true,
            previousSha: first,
          },
        },
        failed: {
          alpha: {
            at: "2026-01-01T00:00:00.000Z",
            reason: "could not be fetched",
            vbbVersion: "1.0.0",
          },
        },
      });
      await service.remove("alpha");

      await seed(list(second, ["alpha"]), { vbbVersion: "1.0.0" });

      const alpha = getInstalledPlugin(db, "alpha");
      expect(alpha?.source).toBe(sourceAt(second));
      expect(alpha?.enabled).toBe(true);
      const after = await readLettlandSeedState(dataDir);
      expect(after.bumping).toEqual({});
      expect(after.failed).toEqual({});
    });

    it("keeps a user removal removed after a completed bump", async () => {
      const first = await commitCollection({ alpha: { version: "1.0.0" } });
      await seed(list(first, ["alpha"]));
      const second = await commitCollection({ alpha: { version: "2.0.0" } });
      await seed(list(second, ["alpha"]));
      expect((await readLettlandSeedState(dataDir)).bumping).toEqual({});
      await service.remove("alpha");
      const install = vi.spyOn(service, "install");

      await seed(list(second, ["alpha"]));

      expect(install).not.toHaveBeenCalled();
      expect(getInstalledPlugin(db, "alpha")).toBeUndefined();
    });

    it("reads a state file written before the bumping field existed", async () => {
      const first = await commitCollection({ alpha: { version: "1.0.0" } });
      await seed(list(first, ["alpha"]));
      const legacy = JSON.parse(await readFile(statePath(), "utf8")) as Record<
        string,
        unknown
      >;
      delete legacy.bumping;
      await writeFile(statePath(), JSON.stringify(legacy));

      const state = await readLettlandSeedState(dataDir);

      expect(state.bumping).toEqual({});
      expect(state.installed.alpha?.sha).toBe(first);
    });
  });

  describe("fetch failures", () => {
    it("counts a failed git clone as transient, retries it, and resets the counter on success", async () => {
      const sha = await commitCollection({ alpha: { version: "1.0.0" } });
      const install = vi.spyOn(service, "install");

      await seed(list(sha, ["alpha"]), {
        repositoryUrl: UNREACHABLE_REPOSITORY,
      });

      let state = await readLettlandSeedState(dataDir);
      expect(state.transientFailures.alpha?.count).toBe(1);
      expect(state.installed).toEqual({});
      expect(state.failed).toEqual({});

      await seed(list(sha, ["alpha"]), {
        repositoryUrl: UNREACHABLE_REPOSITORY,
      });

      state = await readLettlandSeedState(dataDir);
      expect(state.transientFailures.alpha?.count).toBe(2);
      expect(state.transientFailures.alpha?.firstAt).toBe(
        "2026-01-01T00:00:00.000Z",
      );
      expect(install).toHaveBeenCalledTimes(2);

      await seed(list(sha, ["alpha"]));

      state = await readLettlandSeedState(dataDir);
      expect(state.transientFailures).toEqual({});
      expect(state.installed.alpha?.sha).toBe(sha);
      expect(getInstalledPlugin(db, "alpha")?.enabled).toBe(false);
    });

    it("keeps retrying after five failures inside seven days", async () => {
      const sha = await commitCollection({ alpha: { version: "1.0.0" } });
      const install = vi.spyOn(service, "install");

      for (let attempt = 0; attempt < 6; attempt++) {
        clock += DAY_MS;
        await seed(list(sha, ["alpha"]), {
          repositoryUrl: UNREACHABLE_REPOSITORY,
        });
      }

      const state = await readLettlandSeedState(dataDir);
      expect(state.transientFailures.alpha?.count).toBe(6);
      expect(state.failed).toEqual({});
      expect(install).toHaveBeenCalledTimes(6);
    });

    it("records failed after five failures spanning seven days, until the vbb version changes", async () => {
      const sha = await commitCollection({ alpha: { version: "1.0.0" } });
      const install = vi.spyOn(service, "install");
      const target = list(sha, ["alpha"]);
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
    const sha = await commitCollection({
      alpha: { engines: ">=99.0.0", version: "1.0.0" },
    });
    const install = vi.spyOn(service, "install");

    await seed(list(sha, ["alpha"]));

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

    await seed(list(sha, ["alpha"]));
    expect(install).toHaveBeenCalledTimes(1);

    await seed(list(sha, ["alpha"]), { vbbVersion: "1.1.0" });
    expect(install).toHaveBeenCalledTimes(2);
    expect(
      (await readLettlandSeedState(dataDir)).failed.alpha?.vbbVersion,
    ).toBe("1.1.0");
  });

  it("records a plugin missing from the lettland manifest as failed without retrying every start", async () => {
    const sha = await commitCollection({ alpha: { version: "1.0.0" } });
    const install = vi.spyOn(service, "install");

    await seed(list(sha, ["alpha", "ghost"]));
    await seed(list(sha, ["alpha", "ghost"]));

    const state = await readLettlandSeedState(dataDir);
    expect(state.failed.ghost?.reason).toMatch(/no plugin "ghost"/u);
    expect(state.installed.alpha?.sha).toBe(sha);
    expect(install).toHaveBeenCalledTimes(2);
  });

  it("writes the record without reinstalling when the plugin appeared between install and record", async () => {
    const sha = await commitCollection({ alpha: { version: "1.0.0" } });
    await service.install(
      sourceAt(sha),
      { kind: "entry", name: "alpha" },
      { enabled: false },
    );
    expect(existsSync(statePath())).toBe(false);
    const install = vi.spyOn(service, "install");

    await seed(list(sha, ["alpha"]));

    expect(install).not.toHaveBeenCalled();
    expect((await readLettlandSeedState(dataDir)).installed.alpha?.sha).toBe(
      sha,
    );
    expect(getInstalledPlugin(db, "alpha")?.enabled).toBe(false);
  });

  it("skips seeding loudly and leaves a malformed state file unchanged", async () => {
    const sha = await commitCollection({ alpha: { version: "1.0.0" } });
    await mkdir(join(dataDir, "vbb"), { recursive: true });
    await writeFile(statePath(), '{"schemaVersion": 1, "installed": []}');
    const install = vi.spyOn(service, "install");

    await seed(list(sha, ["alpha"]));

    expect(install).not.toHaveBeenCalled();
    expect(getInstalledPlugin(db, "alpha")).toBeUndefined();
    expect(await readFile(statePath(), "utf8")).toBe(
      '{"schemaVersion": 1, "installed": []}',
    );
    expect(messages.error).toHaveLength(1);
    expect(messages.error[0]).toContain("lettland plugin seeding skipped");
  });

  it("reads the pinned list shipped in the repository", async () => {
    const shipped = await loadLettlandSeedList(resolveLettlandSeedListPath());

    expect(shipped.plugins).toContain("tasks-fork");
    expect(shipped.sha).toMatch(/^[0-9a-f]{40}$/u);
  });
});
