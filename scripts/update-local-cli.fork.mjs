import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { request } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import { parse as parseYaml } from "yaml";
import {
  createCliOperationStore,
  readCliOperation,
} from "./local-cli-operation.fork.mjs";
import {
  externalPluginCollections,
  gitOutput,
  npmEnvironment,
  externalPluginSyncAction,
  parseInstalledPlugins,
  pushArguments,
  resolveBbCli,
  resolveExternalPlugins,
  resolveRemoteNames,
  seededPluginIds,
  syncCollectionPlugin,
  unlistedCollectionPluginIds,
  updateOtherPlugins,
} from "./update-local-desktop.fork.mjs";
import { canonicalizeExistingDataDir } from "./install-local-cli-service.fork.mjs";
import {
  cliLockCommand,
  assertCliBootstrapInactive,
  cliProcessCwd,
  cliServiceStatus,
  controlCliService,
  parseCliServiceEnvironment,
  resolveCliServicePort,
} from "./local-cli-platform.fork.mjs";
import { DEFAULT_SERVER_PORT } from "./vbb-brand.fork.mjs";
import {
  assertVbbServer,
  explicitBbCli,
  vbbCliEnvironment,
} from "./vbb-cli-environment.fork.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const upstreamBranch = process.env.BB_LOCAL_UPSTREAM_BRANCH ?? "main";
const forkBranch = process.env.BB_LOCAL_FORK_BRANCH ?? "master";
const defaultTtlMs = 300_000;
export const CLI_NODE_ENGINE = "^22.19.0";

function healthUrl() {
  const port = process.env.BB_SERVER_PORT ?? DEFAULT_SERVER_PORT;
  if (!/^\d+$/u.test(port)) throw new Error("BB_SERVER_PORT must be numeric");
  return `http://127.0.0.1:${port}/health`;
}

export async function resolveCliDataDir(
  options,
  homeDir,
  environment = process.env,
) {
  const requestedDataDirValue = options.dataDir ?? environment.BB_DATA_DIR;
  const requestedDataDir = requestedDataDirValue
    ? await canonicalizeExistingDataDir(requestedDataDirValue)
    : undefined;
  let serviceDataDir;
  try {
    const content = await readFile(
      path.join(homeDir, ".config", "bb-local", "environment"),
      "utf8",
    );
    const entry = parseCliServiceEnvironment(content).BB_DATA_DIR;
    if (entry) serviceDataDir = await canonicalizeExistingDataDir(entry);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (
    requestedDataDir &&
    serviceDataDir &&
    path.normalize(requestedDataDir) !== path.normalize(serviceDataDir)
  ) {
    throw new Error(
      `requested BB data directory ${requestedDataDir} does not match the installed service directory ${serviceDataDir}; rerun the service installer to change it`,
    );
  }
  if (requestedDataDir) return requestedDataDir;
  if (serviceDataDir) return serviceDataDir;
  return canonicalizeExistingDataDir(path.join(homeDir, ".bb"));
}

export function parseStoredDataDir(value) {
  if (value.startsWith('"')) {
    const parsed = JSON.parse(value);
    if (typeof parsed !== "string") throw new Error("BB_DATA_DIR is invalid");
    return parsed;
  }
  return value;
}

export function satisfiesNodeEngine(version, engine) {
  const parsedVersion = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version);
  if (!parsedVersion) return false;
  const actual = parsedVersion.slice(1).map(Number);
  return engine.split("||").some((rawRange) => {
    const range = /^(\^|>=)(\d+)\.(\d+)\.(\d+)$/u.exec(rawRange.trim());
    if (!range) return false;
    const minimum = range.slice(2).map(Number);
    const atLeastMinimum =
      actual.some(
        (part, index) =>
          part > minimum[index] &&
          actual
            .slice(0, index)
            .every((value, prefix) => value === minimum[prefix]),
      ) || actual.every((part, index) => part === minimum[index]);
    return atLeastMinimum && (range[1] === ">=" || actual[0] === minimum[0]);
  });
}

export function assertSupportedCliNode(version) {
  if (!satisfiesNodeEngine(version, CLI_NODE_ENGINE)) {
    throw new Error(
      `Node ${version} must satisfy ${CLI_NODE_ENGINE} for CLI releases.`,
    );
  }
}

export function matchesPackageManagerVersion(actualVersion, packageManager) {
  const required = /^pnpm@(\d+)\.(\d+)\.(\d+)$/u.exec(packageManager);
  const actual = /^(\d+)\.(\d+)\.(\d+)$/u.exec(actualVersion);
  return Boolean(
    required &&
    actual &&
    required.slice(1).join(".") === actual.slice(1).join("."),
  );
}

async function validateToolchain(releaseRoot) {
  const packageJson = JSON.parse(
    await readFile(path.join(repoRoot, "package.json"), "utf8"),
  );
  const appPackageJson = JSON.parse(
    await readFile(
      path.join(repoRoot, "packages", "bb-app", "package.json"),
      "utf8",
    ),
  );
  const nodeEngines = [packageJson.engines?.node, appPackageJson.engines?.node];
  if (
    nodeEngines.some(
      (engine) =>
        typeof engine !== "string" ||
        !satisfiesNodeEngine(process.versions.node, engine),
    )
  ) {
    throw new Error(
      `Node ${process.versions.node} must satisfy ${nodeEngines.join(" and ")}`,
    );
  }
  assertSupportedCliNode(process.versions.node);
  if (
    !matchesPackageManagerVersion(
      run("pnpm", ["--version"], { capture: true }).stdout,
      packageJson.packageManager ?? "",
    )
  ) {
    throw new Error(`pnpm must exactly match ${packageJson.packageManager}`);
  }
  await mkdir(releaseRoot, { recursive: true, mode: 0o700 });
  const availableKb = Number(
    run("df", ["-Pk", releaseRoot], { capture: true })
      .stdout.split("\n")
      .at(-1)
      ?.trim()
      .split(/\s+/u)
      .at(-3),
  );
  if (!Number.isFinite(availableKb) || availableKb < 2 * 1024 * 1024) {
    throw new Error("at least 2 GiB of writable release storage is required");
  }
}

export const CLI_UPDATE_EXIT_CODES = Object.freeze({
  success: 0,
  usage: 2,
  unsupported: 3,
  contention: 4,
  activeWork: 5,
  transport: 6,
  candidateRolledBack: 7,
  rollbackFailed: 8,
  releaseFailed: 9,
  pushFailed: 10,
});

export const FLOCK_CONTENTION_STATUS = 75;

export class CliUpdateError extends Error {
  constructor(message, exitCode, cause, operationPhase = null) {
    super(message, { cause });
    this.name = "CliUpdateError";
    this.exitCode = exitCode;
    this.operationPhase = operationPhase;
  }
}

export function asCliRecoveryError(error) {
  if (
    error instanceof CliUpdateError &&
    error.exitCode === CLI_UPDATE_EXIT_CODES.releaseFailed
  ) {
    return error;
  }
  return new CliUpdateError(
    "CLI recovery failed",
    CLI_UPDATE_EXIT_CODES.releaseFailed,
    error,
  );
}

export function assertOperationDataDir(record, dataDir) {
  if (record.dataDir !== dataDir) {
    throw new Error(
      `operation data directory ${String(record.dataDir)} does not match the selected service directory ${dataDir}`,
    );
  }
}

export function assertSupportedHost(platform, architecture) {
  if (
    !["linux", "darwin"].includes(platform) ||
    !["x64", "arm64"].includes(architecture)
  ) {
    throw new CliUpdateError(
      "The local CLI deployment supports Linux and macOS on x64 and arm64.",
      CLI_UPDATE_EXIT_CODES.unsupported,
    );
  }
}

export function assertCandidateNativeArchitecture(
  releaseDir,
  execute = run,
  platform = process.platform,
  architecture = process.arch,
) {
  const nativeAddon = path.join(
    releaseDir,
    "packages",
    "bb-app",
    "node_modules",
    "better-sqlite3",
    "build",
    "Release",
    "better_sqlite3.node",
  );
  const description = execute("file", ["-b", nativeAddon], {
    capture: true,
  }).stdout;
  const valid = {
    "linux-arm64": /^.*\bELF\b.*\b(?:aarch64|ARM64)\b/u,
    "linux-x64": /^.*\bELF\b.*\bx86-64\b/u,
    "darwin-arm64": /^.*\bMach-O\b.*\barm64\b/u,
    "darwin-x64": /^.*\bMach-O\b.*\bx86_64\b/u,
  }[`${platform}-${architecture}`];
  if (!valid?.test(description)) {
    throw new Error(
      `Candidate native dependency does not match ${platform}-${architecture}: ${description}`,
    );
  }
}

export function parseCliUpdateArgs(argv) {
  const options = {
    allowActiveWork: false,
    bootstrap: false,
    check: false,
    dataDir: undefined,
    otherPlugins: true,
    plugins: true,
    pluginsOnly: false,
    push: true,
    recover: undefined,
    stageOnly: false,
    status: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") continue;
    if (argument === "--allow-active-work") options.allowActiveWork = true;
    else if (argument === "--bootstrap") options.bootstrap = true;
    else if (argument === "--check") options.check = true;
    else if (argument === "--skip-plugins") options.plugins = false;
    else if (argument === "--skip-other-plugins") options.otherPlugins = false;
    else if (argument === "--skip-push") options.push = false;
    else if (argument === "--stage-only") options.stageOnly = true;
    else if (argument === "--plugins-only") options.pluginsOnly = true;
    else if (argument === "--data-dir") {
      const value = argv[index + 1];
      index += 1;
      if (!value || !path.isAbsolute(value))
        throw new Error("--data-dir requires an absolute path");
      options.dataDir = value;
    } else if (argument === "--recover") {
      const value = argv[index + 1];
      index += 1;
      if (!value || value.startsWith("--"))
        throw new Error("--recover requires an operation ID");
      options.recover = value;
    } else if (argument === "--status") {
      const value = argv[index + 1];
      if (value && !value.startsWith("--")) {
        options.status = value;
        index += 1;
      } else {
        options.status = "latest";
      }
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
  }
  const modes = [
    options.check,
    options.stageOnly,
    options.bootstrap,
    options.recover !== undefined,
    options.status !== undefined,
    options.pluginsOnly,
  ].filter(Boolean);
  if (modes.length > 1)
    throw new Error(
      "--check, --stage-only, --bootstrap, --recover, --status, and --plugins-only are mutually exclusive",
    );
  if (options.pluginsOnly) {
    const ignored = [
      [!options.plugins, "--skip-plugins"],
      [!options.push, "--skip-push"],
      [options.allowActiveWork, "--allow-active-work"],
    ].find(([present]) => present);
    if (ignored !== undefined)
      throw new Error(`--plugins-only cannot be combined with ${ignored[1]}`);
  }
  return options;
}

export function buildSandboxCommand({
  platform = process.platform,
  operationId,
  candidateDir,
  cacheDir,
  dataDir,
  toolPaths = ["/usr"],
  network = false,
  userRuntimeDir = `/run/user/${typeof process.getuid === "function" ? process.getuid() : "0"}`,
  command,
}) {
  if (platform === "darwin") {
    for (const value of [candidateDir, cacheDir, dataDir, ...toolPaths]) {
      if (!path.isAbsolute(value) || /[\r\n]/u.test(value))
        throw new Error(
          "CLI sandbox paths must be absolute single-line paths.",
        );
    }
    return {
      executable: "/usr/bin/env",
      args: [
        "-i",
        `PATH=${toolPaths.flatMap((p) => [p, path.join(p, "bin")]).join(":")}:/usr/local/bin:/usr/bin:/bin`,
        `HOME=${cacheDir}`,
        `TMPDIR=${cacheDir}`,
        `PNPM_HOME=${path.join(cacheDir, "pnpm-home")}`,
        `npm_config_cache=${path.join(cacheDir, "npm-cache")}`,
        "npm_config_child_concurrency=1",
        `npm_config_nodedir=${toolPaths[0]}`,
        "npm_config_jobs=1",
        `TURBO_CACHE_DIR=${path.join(cacheDir, "turbo-cache")}`,
        "TURBO_CONCURRENCY=1",
        ...command,
      ],
    };
  }
  for (const value of [
    candidateDir,
    cacheDir,
    dataDir,
    userRuntimeDir,
    ...toolPaths,
  ]) {
    if (!path.isAbsolute(value) || /[\r\n]/u.test(value))
      throw new Error("sandbox paths must be absolute single-line paths");
  }
  return {
    executable: "systemd-run",
    args: [
      "--user",
      "--wait",
      "--pipe",
      "--collect",
      `--unit=bb-local-build-${operationId.replace(/[^a-zA-Z0-9_.-]/gu, "-")}`,
      "--property",
      "ProtectSystem=strict",
      "--property",
      "ProtectHome=read-only",
      "--property",
      "PrivateTmp=yes",
      "--property",
      "PrivateUsers=yes",
      "--property",
      "PrivateDevices=yes",
      "--property",
      `PrivateNetwork=${network ? "no" : "yes"}`,
      "--property",
      "ProtectProc=ptraceable",
      "--property",
      "ProcSubset=pid",
      "--property",
      "ProtectControlGroups=yes",
      "--property",
      "ProtectKernelModules=yes",
      "--property",
      "ProtectKernelTunables=yes",
      "--property",
      "LockPersonality=yes",
      "--property",
      "RestrictNamespaces=yes",
      "--property",
      "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
      "--property",
      "NoNewPrivileges=yes",
      "--property",
      "RestrictSUIDSGID=yes",
      "--property",
      "UMask=0077",
      "--property",
      `ReadWritePaths=${JSON.stringify(candidateDir)} ${JSON.stringify(cacheDir)}`,
      "--property",
      `BindPaths=${JSON.stringify(candidateDir)} ${JSON.stringify(cacheDir)}`,
      "--property",
      `BindReadOnlyPaths=${toolPaths.map((toolPath) => JSON.stringify(toolPath)).join(" ")}`,
      "--property",
      `InaccessiblePaths=${[
        dataDir,
        userRuntimeDir,
        "-/run/containerd",
        "-/run/dbus",
        "-/run/docker.sock",
        "-/run/podman",
        "-/var/run/docker.sock",
        "-/var/run/podman",
      ]
        .map((sandboxPath) => JSON.stringify(sandboxPath))
        .join(" ")}`,
      `--working-directory=${candidateDir}`,
      "--",
      "/usr/bin/env",
      "-i",
      `PATH=${toolPaths.flatMap((toolPath) => [toolPath, path.join(toolPath, "bin")]).join(":")}:/usr/local/bin:/usr/bin:/bin`,
      `PNPM_HOME=${path.join(cacheDir, "pnpm-home")}`,
      `npm_config_cache=${path.join(cacheDir, "npm-cache")}`,
      "npm_config_child_concurrency=1",
      `npm_config_nodedir=${toolPaths[0]}`,
      "npm_config_jobs=1",
      `TURBO_CACHE_DIR=${path.join(cacheDir, "turbo-cache")}`,
      "TURBO_CONCURRENCY=1",
      ...command,
    ],
  };
}

export async function validateCandidateFetchInputs(candidateDir) {
  const rejectedConfigPaths = [".npmrc", ".pnpmfile.cjs"];
  for (const relativePath of rejectedConfigPaths) {
    try {
      await lstat(path.join(candidateDir, relativePath));
      throw new Error(
        `candidate package-manager config is forbidden: ${relativePath}`,
      );
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  const pnpmLock = parseYaml(
    await readFile(path.join(candidateDir, "pnpm-lock.yaml"), "utf8"),
    { maxAliasCount: 0, merge: false },
  );
  validatePnpmLockValue(pnpmLock);
}

function validatePnpmLockValue(value) {
  if (Array.isArray(value)) {
    for (const entry of value) validatePnpmLockValue(entry);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, entry] of Object.entries(value)) {
    if (key === "resolution") {
      if (
        typeof entry !== "object" ||
        entry === null ||
        Array.isArray(entry) ||
        Object.keys(entry).length !== 1 ||
        typeof entry.integrity !== "string" ||
        !/^sha512-[a-zA-Z0-9+/]+={0,2}$/u.test(entry.integrity)
      ) {
        throw new Error(
          "pnpm lock contains a non-registry dependency resolution",
        );
      }
    }
    if (
      (key === "specifier" || key === "version") &&
      typeof entry === "string" &&
      /^(?:git(?:\+[^:]+)?:|git@|github:|gitlab:|bitbucket:|https?:|ssh:|file:)/iu.test(
        entry,
      )
    ) {
      throw new Error("pnpm lock contains a non-registry dependency");
    }
    validatePnpmLockValue(entry);
  }
}

export function candidateBuildCommands(
  dataDir,
  cacheDir = "/tmp/bb-build-cache",
  platform = process.platform,
) {
  if (!path.isAbsolute(dataDir) || /[\r\n]/u.test(dataDir)) {
    throw new Error("BB data directory must be an absolute single-line path");
  }
  const npmConfigPath = path.join(cacheDir, "empty-npmrc");
  return [
    ...(platform === "linux"
      ? [
          ["/usr/bin/test", "!", "-r", path.join(dataDir, "bb.db")],
          [
            "/usr/bin/test",
            "!",
            "-r",
            path.join(dataDir, "admin", "capability"),
          ],
          [
            "/usr/bin/test",
            "!",
            "-r",
            path.join(dataDir, "admin", "operations"),
          ],
        ]
      : []),
    ["/usr/bin/touch", npmConfigPath],
    [
      "pnpm",
      "fetch",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--ignore-pnpmfile",
      "--store-dir",
      path.join(cacheDir, "pnpm-store"),
    ],
    [
      "pnpm",
      "install",
      "--frozen-lockfile",
      "--offline",
      "--store-dir",
      path.join(cacheDir, "pnpm-store"),
    ],
    [
      "pnpm",
      "--filter",
      "bb-app",
      "rebuild",
      "better-sqlite3",
      "--store-dir",
      path.join(cacheDir, "pnpm-store"),
    ],
    [
      "node",
      "--test",
      "--test-concurrency=1",
      "scripts/update-local-cli.fork.test.mjs",
    ],
    [
      "pnpm",
      "exec",
      "turbo",
      "run",
      "build",
      "--concurrency=1",
      "--filter=bb-app",
    ],
    [
      "npm",
      "install",
      "--ignore-scripts",
      "--install-links=true",
      "--package-lock=false",
      "--no-audit",
      "--no-fund",
      "--prefix",
      path.join(cacheDir, "bb-app-smoke-warm"),
      "--cache",
      path.join(cacheDir, "npm-cache"),
      "--userconfig=/dev/null",
      `--globalconfig=${npmConfigPath}`,
      "--registry=https://registry.npmjs.org",
      "--git=/usr/bin/false",
      "./packages/bb-app",
    ],
    [
      "/usr/bin/env",
      "BB_APP_SMOKE_USE_WORKSPACE_ARTIFACTS=true",
      "npm_config_offline=true",
      "npm_config_prefer_offline=true",
      "npm_config_fetch_retries=0",
      "npm_config_userconfig=/dev/null",
      `npm_config_globalconfig=${npmConfigPath}`,
      "npm_config_registry=https://registry.npmjs.org",
      "npm_config_git=/usr/bin/false",
      "pnpm",
      "--filter",
      "bb-app",
      "smoke:tarball",
    ],
  ];
}

export function candidateCommandNeedsNetwork(command) {
  return (
    (command[0] === "pnpm" && command[1] === "fetch") ||
    (command[0] === "npm" &&
      command[1] === "install" &&
      command.includes("--ignore-scripts"))
  );
}

function activeEntries(response) {
  return Object.entries(response.activity?.activeByKind ?? {})
    .filter(([, count]) => count > 0)
    .sort(([left], [right]) => left.localeCompare(right));
}

async function confirmActiveWork(entries) {
  const summary = entries.map(([kind, count]) => `${kind}=${count}`).join(",");
  const expected = `ALLOW ACTIVE WORK ${summary}`;
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    return false;
  }
  const prompt = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await prompt.question(
      `Active work remains: ${summary}\nType ${expected} to continue: `,
    );
    return answer === expected;
  } finally {
    prompt.close();
  }
}

export async function activateCliRelease(input, { admin, runtime }) {
  let acquired;
  try {
    acquired = await admin.acquire({
      operationId: input.operationId,
      ownerSecret: input.ownerSecret,
      reason: input.reason,
      ttlMs: input.ttlMs,
    });
  } catch (error) {
    throw new CliUpdateError(
      "maintenance acquisition or its ordered daemon barrier failed",
      CLI_UPDATE_EXIT_CODES.transport,
      error,
      "barrier-failed",
    );
  }
  if (!acquired.lease || acquired.lease.phase !== "draining") {
    throw new CliUpdateError(
      "maintenance acquisition did not return a draining lease",
      CLI_UPDATE_EXIT_CODES.transport,
    );
  }
  if (acquired.barrier.some((host) => host.state !== "quiesced")) {
    throw new CliUpdateError(
      "not every daemon acknowledged the ordered quiesce barrier",
      CLI_UPDATE_EXIT_CODES.transport,
    );
  }
  const active = activeEntries(acquired);
  const activeWorkAccepted =
    active.length > 0 &&
    input.allowActiveWork &&
    (await runtime.confirmActiveWork?.(active)) === true;
  if (active.length > 0 && !activeWorkAccepted) {
    try {
      await admin.release({
        operationId: input.operationId,
        ownerSecret: input.ownerSecret,
        resolution: "force-aborted",
      });
    } catch (error) {
      throw new CliUpdateError(
        "active work blocked activation and maintenance release failed",
        CLI_UPDATE_EXIT_CODES.releaseFailed,
        error,
      );
    }
    throw new CliUpdateError(
      `active work remains after the barrier: ${active.map(([kind, count]) => `${kind}=${count}`).join(", ")}${input.allowActiveWork ? "; exact operator confirmation was not provided" : ""}`,
      CLI_UPDATE_EXIT_CODES.activeWork,
    );
  }
  await runtime.reportPhase?.("sealing");
  let sealResult;
  try {
    sealResult = await admin.seal({
      operationId: input.operationId,
      ownerSecret: input.ownerSecret,
      candidateRelease: input.candidateRelease,
      previousRelease: input.previousRelease,
      allowActiveWork: input.allowActiveWork,
    });
  } catch (error) {
    throw new CliUpdateError(
      "maintenance could not reach the durable sealed phase; service restart was not attempted",
      CLI_UPDATE_EXIT_CODES.transport,
      error,
      "barrier-failed",
    );
  }
  if (sealResult.lease?.phase !== "sealed") {
    throw new CliUpdateError(
      "maintenance seal did not reach the durable sealed phase; service restart was not attempted",
      CLI_UPDATE_EXIT_CODES.transport,
      undefined,
      "barrier-failed",
    );
  }
  await runtime.reportPhase?.("sealed");

  let maintenancePhase = "sealed";
  let candidateFailure;
  try {
    await admin.transition({
      operationId: input.operationId,
      ownerSecret: input.ownerSecret,
      expectedPhase: "sealed",
      phase: "activating",
    });
    maintenancePhase = "activating";
    await runtime.reportPhase?.("activating");
    await runtime.switchCurrent(input.candidateRelease);
    await runtime.restart();
    await runtime.waitForAdmin(input.candidateRelease);
    await admin.transition({
      operationId: input.operationId,
      ownerSecret: input.ownerSecret,
      expectedPhase: "activating",
      phase: "verifying",
    });
    maintenancePhase = "verifying";
    await runtime.reportPhase?.("verifying");
    await runtime.verify(
      input.candidateRelease,
      acquired.barrier.map((host) => host.hostId),
    );
    if (input.plugins) {
      await runtime.reportPhase?.("plugins");
      await runtime.installPlugins();
    }
  } catch (error) {
    candidateFailure = error;
  }

  if (candidateFailure !== undefined) {
    try {
      await runtime.reportPhase?.("rolling-back");
      await runtime.switchCurrent(input.previousRelease);
      await runtime.restart();
      await runtime.verify(
        input.previousRelease,
        acquired.barrier.map((host) => host.hostId),
      );
      if (
        candidateFailure instanceof CliUpdateError &&
        candidateFailure.exitCode === CLI_UPDATE_EXIT_CODES.rollbackFailed
      ) {
        throw candidateFailure;
      }
      await admin.transition({
        operationId: input.operationId,
        ownerSecret: input.ownerSecret,
        expectedPhase: maintenancePhase,
        phase: "rolling-back",
      });
      await runtime.reportPhase?.("rollback-verified");
    } catch (rollbackError) {
      try {
        let retainedPhase = (await admin.status()).lease?.phase;
        if (retainedPhase === maintenancePhase) {
          await admin.transition({
            operationId: input.operationId,
            ownerSecret: input.ownerSecret,
            expectedPhase: retainedPhase,
            phase: "rolling-back",
          });
          retainedPhase = "rolling-back";
        }
        if (retainedPhase === "rolling-back") {
          await admin.transition({
            operationId: input.operationId,
            ownerSecret: input.ownerSecret,
            expectedPhase: "rolling-back",
            phase: "rollback-failed",
          });
        }
      } catch {}
      throw new CliUpdateError(
        "candidate and rollback verification failed; fail-closed maintenance remains sealed",
        CLI_UPDATE_EXIT_CODES.rollbackFailed,
        rollbackError,
      );
    }
    try {
      await runtime.reportPhase?.("releasing");
      await admin.release({
        operationId: input.operationId,
        ownerSecret: input.ownerSecret,
        resolution: "rolled-back",
      });
    } catch (error) {
      throw new CliUpdateError(
        "rollback was verified but maintenance release failed",
        CLI_UPDATE_EXIT_CODES.releaseFailed,
        error,
      );
    }
    throw new CliUpdateError(
      "candidate verification failed; previous release was restored and verified",
      CLI_UPDATE_EXIT_CODES.candidateRolledBack,
      candidateFailure,
    );
  }

  try {
    await runtime.reportPhase?.("releasing");
    await admin.release({
      operationId: input.operationId,
      ownerSecret: input.ownerSecret,
      resolution: "completed",
    });
  } catch (error) {
    throw new CliUpdateError(
      "candidate is healthy but maintenance release failed",
      CLI_UPDATE_EXIT_CODES.releaseFailed,
      error,
    );
  }
  return { activated: true };
}

export async function activateBootstrapRelease(input, { runtime }) {
  try {
    await runtime.reportPhase("activating");
    await runtime.switchCurrent(input.candidateRelease);
    await runtime.start();
    await runtime.reportPhase("verifying");
    await runtime.verify(input.candidateRelease);
  } catch (error) {
    let restorationError;
    try {
      if (input.previousRelease !== "none") {
        await runtime.restorePrevious(input.previousRelease);
      } else {
        await runtime.restoreInactive();
      }
    } catch (caught) {
      restorationError = caught;
    }
    let reportingError;
    try {
      await runtime.reportFailure(restorationError ?? error);
    } catch (caught) {
      reportingError = caught;
    }
    if (restorationError !== undefined) {
      throw new CliUpdateError(
        "bootstrap candidate and rollback both failed; recovery is required",
        CLI_UPDATE_EXIT_CODES.rollbackFailed,
        new AggregateError(
          [error, restorationError, reportingError].filter(
            (failure) => failure !== undefined,
          ),
          "bootstrap activation and rollback failures",
        ),
      );
    }
    if (reportingError !== undefined) {
      throw new CliUpdateError(
        "bootstrap candidate was restored but its failure record could not be persisted",
        CLI_UPDATE_EXIT_CODES.releaseFailed,
        reportingError,
      );
    }
    throw new CliUpdateError(
      "bootstrap candidate failed; the previous service state was restored",
      CLI_UPDATE_EXIT_CODES.candidateRolledBack,
      error,
    );
  }
}

function run(command, args, options = {}) {
  const environment = { ...process.env, ...options.env };
  for (const key of Object.keys(environment)) {
    if (environment[key] === undefined) delete environment[key];
  }
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    encoding: "utf8",
    env: command === "npm" ? npmEnvironment(environment) : environment,
    stdio: options.capture ? "pipe" : "inherit",
    timeout: options.timeoutMs,
  });
  if (result.error) throw result.error;
  const status = result.status ?? 1;
  if (status !== 0 && !options.allowFailure) {
    const details = [result.stdout, result.stderr]
      .filter((value) => typeof value === "string" && value.trim())
      .join("\n");
    throw new Error(
      `${command} ${args.join(" ")} exited ${status}${details ? `\n${details.trim()}` : ""}`,
    );
  }
  return {
    status,
    stdout: typeof result.stdout === "string" ? result.stdout.trim() : "",
    stderr: typeof result.stderr === "string" ? result.stderr.trim() : "",
  };
}

function serviceAction(action) {
  return controlCliService({
    platform: process.platform,
    uid: process.getuid(),
    plistPath: path.join(
      os.homedir(),
      "Library",
      "LaunchAgents",
      "app.vbb.local-cli.plist",
    ),
    action,
    execute: (command, args, options) =>
      run(command, args, { ...options, timeoutMs: 30_000 }),
  });
}

function readCliPluginSource(cli, id, execute) {
  const result = execute(cli, ["plugin", "source", id, "--json"], {
    allowFailure: true,
    capture: true,
  });
  if (result.status === 0) {
    const parsed = JSON.parse(result.stdout);
    if (typeof parsed.requested !== "string") {
      throw new Error(`plugin ${id} returned an invalid requested source`);
    }
    return {
      requested: parsed.requested,
      subdirectory:
        typeof parsed.subdirectory === "string"
          ? parsed.subdirectory
          : undefined,
      tagPrefix:
        typeof parsed.tagPrefix === "string" ? parsed.tagPrefix : undefined,
    };
  }
  if (`${result.stdout}\n${result.stderr}`.includes("unknown plugin")) {
    return null;
  }
  throw new Error(
    `cannot inspect plugin ${id}\n${result.stderr || result.stdout}`,
  );
}

function installCliPluginSource(cli, source, execute, enabled = true) {
  const args = ["plugin", "install", "--yes"];
  if (!enabled) args.push("--disabled");
  if (source.subdirectory !== undefined) {
    args.push("--subdirectory", source.subdirectory);
  }
  if (source.tagPrefix !== undefined) {
    args.push("--tag-prefix", source.tagPrefix);
  }
  args.push(source.requested);
  execute(cli, args);
}

function restoreCliPluginSource(cli, id, source, execute, enabled = true) {
  const current = readCliPluginSource(cli, id, execute);
  if (JSON.stringify(current) === JSON.stringify(source)) return;
  if (
    current !== null &&
    (source === null ||
      current.subdirectory !== source.subdirectory ||
      externalPluginSyncAction(current.requested, source.requested) ===
        "other-source")
  ) {
    execute(cli, ["plugin", "remove", id]);
  }
  if (source !== null) installCliPluginSource(cli, source, execute, enabled);
  const restored = readCliPluginSource(cli, id, execute);
  if (JSON.stringify(restored) !== JSON.stringify(source)) {
    throw new Error(`plugin ${id} source restoration did not persist`);
  }
}

export function syncCliPlugins({ cli, plugins, collections }, execute = run) {
  const readSource = (id) => readCliPluginSource(cli, id, execute);
  const installed = parseInstalledPlugins(
    execute(cli, ["plugin", "list", "--json"], { capture: true }).stdout,
  );
  const unlisted = unlistedCollectionPluginIds(installed, collections, plugins);
  const enabledById = new Map(
    installed.map((plugin) => [plugin.id, plugin.enabled]),
  );
  const snapshots = new Map(
    [...plugins.map((plugin) => plugin.id), ...unlisted].map((id) => [
      id,
      readSource(id),
    ]),
  );
  const touched = [];
  try {
    for (const plugin of plugins) {
      touched.push(plugin.id);
      syncCollectionPlugin(
        plugin,
        snapshots.get(plugin.id)?.requested ?? null,
        {
          command: (args, options) => execute(cli, args, options),
          enabled: enabledById.get(plugin.id) ?? true,
          readSource,
        },
      );
    }
    if (unlisted.length > 0) {
      console.log(
        `Removing ${unlisted.length} external plugin(s) no longer in the collection manifest; their settings, secrets, and schedules are dropped: ${unlisted.join(", ")}`,
      );
    }
    for (const id of unlisted) {
      touched.push(id);
      execute(cli, ["plugin", "remove", id]);
    }
  } catch (error) {
    const restorationErrors = [];
    for (const id of touched.toReversed()) {
      try {
        restoreCliPluginSource(
          cli,
          id,
          snapshots.get(id),
          execute,
          enabledById.get(id) ?? true,
        );
      } catch (restorationError) {
        restorationErrors.push(restorationError);
      }
    }
    if (restorationErrors.length > 0) {
      throw new CliUpdateError(
        "plugin synchronization and source restoration both failed",
        CLI_UPDATE_EXIT_CODES.rollbackFailed,
        new AggregateError(
          [error, ...restorationErrors],
          "plugin synchronization rollback failures",
        ),
        "rollback-failed",
      );
    }
    throw error;
  }
}

function withDataDir(execute, dataDir) {
  return (command, args, options = {}) =>
    execute(command, args, {
      ...options,
      env: {
        ...vbbCliEnvironment(command),
        ...options.env,
        BB_DATA_DIR: dataDir,
      },
    });
}

function cliOtherPluginsOptions(cli, execute) {
  return {
    command: (args, options) => execute(cli, args, options),
  };
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export async function resolveExplicitCli(
  env = process.env,
  resolveCli = resolveBbCli,
) {
  const explicit = explicitBbCli(env);
  if (explicit === undefined) return null;
  return resolveCli({ BB_CLI: explicit });
}

export async function syncCliPluginsOnly(
  { dataDir, currentPath, releaseRoot, otherPlugins = true },
  {
    readlinkImpl = readlink,
    validateRelease = validateOwnedCliRelease,
    maintenanceStatus = (directory) =>
      createMaintenanceAdminClient(directory, null).status(),
    resolveCli = resolveBbCli,
    resolvePlugins = resolveExternalPlugins,
    updateOthers = updateOtherPlugins,
    isExecutable = async (file) => {
      try {
        await access(file, fsConstants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
    execute = run,
    env = process.env,
    assertServer = () => assertVbbServer(env),
  } = {},
) {
  let explicitCli;
  try {
    explicitCli = await resolveExplicitCli(env, resolveCli);
  } catch (error) {
    throw new CliUpdateError(
      errorMessage(error),
      CLI_UPDATE_EXIT_CODES.usage,
      error,
    );
  }
  let target;
  try {
    target = await readlinkImpl(currentPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new CliUpdateError(
        `no active release at ${currentPath}; run a full pnpm cli:local:update (or --bootstrap) first`,
        CLI_UPDATE_EXIT_CODES.unsupported,
        error,
      );
    }
    throw new CliUpdateError(
      `active release at ${currentPath} is not a valid owned release: ${errorMessage(error)}; run a full pnpm cli:local:update (or --bootstrap)`,
      CLI_UPDATE_EXIT_CODES.unsupported,
      error,
    );
  }
  let release;
  try {
    release = await validateRelease(releaseRoot, target);
  } catch (error) {
    throw new CliUpdateError(
      `active release at ${currentPath} is not a valid owned release: ${errorMessage(error)}; run a full pnpm cli:local:update (or --bootstrap)`,
      CLI_UPDATE_EXIT_CODES.unsupported,
      error,
    );
  }
  let status;
  try {
    status = await maintenanceStatus(dataDir);
  } catch (error) {
    throw new CliUpdateError(
      "The CLI service is not reachable through its maintenance socket. Start the installed service.",
      CLI_UPDATE_EXIT_CODES.transport,
      error,
    );
  }
  if (status.lease) {
    throw new CliUpdateError(
      `maintenance is held by operation ${status.lease.operationId} (${status.lease.phase}); finish or --recover it before --plugins-only`,
      CLI_UPDATE_EXIT_CODES.contention,
    );
  }
  const cli =
    explicitCli ??
    path.join(release, "packages", "bb-app", "host-daemon", "dist", "bb");
  if (explicitCli === null && !(await isExecutable(cli))) {
    throw new CliUpdateError(
      `bb CLI not found or not executable at ${cli}; run a full pnpm cli:local:update`,
      CLI_UPDATE_EXIT_CODES.unsupported,
    );
  }
  const executeWithDataDir = withDataDir(execute, dataDir);
  let plugins;
  try {
    plugins = await resolvePlugins(externalPluginCollections);
    const ids = plugins.map((plugin) => plugin.id).join(", ");
    console.log(`External plugin(s) to synchronize: ${ids}`);
    await assertServer();
    syncCliPlugins(
      { cli, plugins, collections: externalPluginCollections },
      executeWithDataDir,
    );
    console.log(
      `Synced ${plugins.length} external plugin(s) from ${externalPluginCollections
        .map((collection) => collection.source)
        .join(", ")}: ${ids}`,
    );
  } catch (error) {
    if (
      error instanceof CliUpdateError &&
      error.exitCode === CLI_UPDATE_EXIT_CODES.rollbackFailed
    ) {
      const [syncError, ...restoreErrors] =
        error.cause instanceof AggregateError
          ? error.cause.errors.map(errorMessage)
          : [errorMessage(error.cause ?? error)];
      throw new CliUpdateError(
        `plugin synchronization failed (${syncError}) and restoring previous plugin sources also failed: ${restoreErrors.length > 0 ? restoreErrors.join("; ") : errorMessage(error)}; no maintenance was held — inspect with BB_DATA_DIR="${dataDir}" "${cli}" plugin list and rerun --plugins-only`,
        CLI_UPDATE_EXIT_CODES.rollbackFailed,
        error,
      );
    }
    throw new CliUpdateError(
      `plugin synchronization failed: ${errorMessage(error)}`,
      CLI_UPDATE_EXIT_CODES.releaseFailed,
      error,
    );
  }
  if (otherPlugins) {
    await updateOthers(
      seededPluginIds(plugins),
      cliOtherPluginsOptions(cli, executeWithDataDir),
    );
  }
}

function configuredRemotes() {
  const output = run("git", ["remote", "-v"], { capture: true }).stdout;
  const seen = new Map();
  for (const line of output.split("\n")) {
    const match = /^(\S+)\s+(\S+)\s+\(fetch\)$/u.exec(line.trim());
    if (match && !seen.has(match[1])) seen.set(match[1], match[2]);
  }
  return [...seen].map(([name, url]) => ({ name, url }));
}

function activeRemotes() {
  return resolveRemoteNames(configuredRemotes(), {
    ...(process.env.BB_LOCAL_UPSTREAM_REMOTE
      ? { upstream: process.env.BB_LOCAL_UPSTREAM_REMOTE }
      : {}),
    ...(process.env.BB_LOCAL_FORK_REMOTE
      ? { fork: process.env.BB_LOCAL_FORK_REMOTE }
      : {}),
  });
}

function requireCleanPrimary() {
  const root = path.resolve(gitOutput(["rev-parse", "--show-toplevel"]));
  if (root !== repoRoot) throw new Error(`run this command from ${repoRoot}`);
  const branch = gitOutput(["branch", "--show-current"]);
  if (!branch) throw new Error("the primary checkout is detached");
  const status = gitOutput([
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
  ]);
  if (status) throw new Error(`the primary checkout is not clean\n${status}`);
  return branch;
}

export function assertPushBranch(branch, targetBranch, push) {
  if (push && branch !== targetBranch) {
    throw new Error(
      `refusing to push branch ${branch} over ${targetBranch}; check out ${targetBranch} or use --skip-push`,
    );
  }
}

export function createMaintenanceAdminClient(dataDir, ownerSecret) {
  const socketPath = path.join(dataDir, "admin", "maintenance.sock");
  const capabilityPath = path.join(dataDir, "admin", "capability");
  const invoke = async (requestPath, body) => {
    const capability = (await readFile(capabilityPath, "utf8")).trim();
    if (!capability) throw new Error("admin capability file is empty");
    const encodedBody = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          socketPath,
          path: requestPath,
          method: encodedBody === undefined ? "GET" : "POST",
          headers: {
            authorization: `Bearer ${capability}`,
            ...(encodedBody === undefined
              ? {}
              : {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(encodedBody),
                }),
          },
        },
        (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () => {
            try {
              const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              const status = response.statusCode ?? 500;
              if (status < 200 || status >= 300) {
                reject(
                  new Error(
                    `maintenance request failed with HTTP ${status}: ${typeof value?.message === "string" ? value.message : "unknown error"}`,
                  ),
                );
                return;
              }
              resolve(value);
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      outgoing.setTimeout(35_000, () =>
        outgoing.destroy(new Error("maintenance request timed out")),
      );
      outgoing.once("error", reject);
      if (encodedBody !== undefined) outgoing.write(encodedBody);
      outgoing.end();
    });
  };
  return {
    acquire: (input) =>
      invoke("/maintenance/acquisitions", {
        operationId: input.operationId,
        ownerSecret,
        reason: input.reason,
        ttlMs: input.ttlMs,
      }),
    seal: (input) => invoke("/maintenance/seal", { ...input, ownerSecret }),
    transition: (input) =>
      invoke("/maintenance/transition", { ...input, ownerSecret }),
    release: (input) =>
      invoke("/maintenance/release", { ...input, ownerSecret }),
    recover: (operationId) =>
      invoke("/maintenance/recover", { operationId, ownerSecret }),
    identity: () => invoke("/identity"),
    status: () => invoke("/maintenance"),
  };
}

export function assertRuntimeReleaseIdentity(
  identity,
  expectedRelease,
  expectedHostIds = [],
  requireConnectedHost = false,
) {
  if (identity.service !== "bb-maintenance" || identity.protocolVersion !== 2) {
    throw new Error(
      "running service does not implement maintenance protocol 2",
    );
  }
  if (identity.releaseIdentity !== expectedRelease) {
    throw new Error(
      `running release identity ${identity.releaseIdentity} does not match ${expectedRelease}`,
    );
  }
  if (
    !Array.isArray(identity.connectedHostIds) ||
    !identity.connectedHostIds.every((hostId) => typeof hostId === "string")
  ) {
    throw new Error("maintenance identity has invalid connected host IDs");
  }
  const connectedHostIds = new Set(identity.connectedHostIds);
  const missingHostIds = expectedHostIds.filter(
    (hostId) => !connectedHostIds.has(hostId),
  );
  if (missingHostIds.length > 0) {
    throw new Error(
      `running release is missing expected host daemons: ${missingHostIds.join(", ")}`,
    );
  }
  if (requireConnectedHost && connectedHostIds.size === 0) {
    throw new Error("running release has no connected host daemon");
  }
}

export function assertServiceProcessRelease(actualRelease, expectedRelease) {
  if (actualRelease !== expectedRelease) {
    throw new Error(
      `service process release ${actualRelease} does not match ${expectedRelease}`,
    );
  }
}

export function assertCurrentReleaseTarget(actualRelease, expectedRelease) {
  if (actualRelease !== expectedRelease) {
    throw new Error(
      `current release target ${actualRelease} does not match ${expectedRelease}`,
    );
  }
}

export async function waitForServiceProcessRelease(
  expectedRelease,
  {
    execute = run,
    resolveRealpath = realpath,
    wait = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
    now = Date.now,
    deadlineMs = 10_000,
    platform = process.platform,
    uid = process.getuid(),
  } = {},
) {
  const deadline = now() + deadlineMs;
  let lastError;
  while (true) {
    const { pid } = cliServiceStatus({ platform, uid, execute });
    if (pid) {
      try {
        assertServiceProcessRelease(
          await cliProcessCwd({ platform, pid, execute, resolveRealpath }),
          expectedRelease,
        );
        return;
      } catch (error) {
        lastError = error;
      }
    } else {
      lastError = new Error("CLI service has no running main process.");
    }
    if (now() >= deadline) throw lastError;
    await wait(50);
  }
}

async function verifyServiceProcessRelease(expectedRelease) {
  await waitForServiceProcessRelease(expectedRelease);
}

async function waitForRuntimeIdentity(
  admin,
  expectedRelease,
  expectedHostIds = [],
  requireConnectedHost = false,
  deadlineMs = 30_000,
) {
  const deadline = Date.now() + deadlineMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const identity = await admin.identity();
      assertRuntimeReleaseIdentity(
        identity,
        expectedRelease,
        expectedHostIds,
        requireConnectedHost,
      );
      return identity;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `runtime identity verification timed out: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

async function atomicCurrentSwitch(currentPath, target) {
  const temporary = `${currentPath}.next-${process.pid}`;
  await rm(temporary, { force: true });
  await symlink(target, temporary);
  await rename(temporary, currentPath);
}

export async function validateOwnedCliRelease(releaseRoot, target) {
  const resolvedRoot = path.resolve(releaseRoot);
  const resolvedTarget = path.resolve(target);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (!relative || relative.startsWith("..") || relative.includes(path.sep)) {
    throw new Error(`release is outside the owned release root: ${target}`);
  }
  const releaseStat = await lstat(resolvedTarget);
  if (!releaseStat.isDirectory() || releaseStat.isSymbolicLink()) {
    throw new Error(`release is not an owned directory: ${target}`);
  }
  const canonicalTarget = path.join(await realpath(resolvedRoot), relative);
  if ((await realpath(resolvedTarget)) !== canonicalTarget) {
    throw new Error(`release resolves outside its owned path: ${target}`);
  }
  const marker = JSON.parse(
    await readFile(path.join(resolvedTarget, ".bb-vps-release.json"), "utf8"),
  );
  if (
    marker.complete !== true ||
    marker.commit !== path.basename(resolvedTarget)
  ) {
    throw new Error(`release completion marker does not match: ${target}`);
  }
  return resolvedTarget;
}

async function waitForHealth(url, deadlineMs = 30_000) {
  const deadline = Date.now() + deadlineMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (response.ok && (await response.json()).ok === true) return;
      lastError = new Error(`health returned HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `health verification timed out: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

async function makeReleaseReadOnly(releaseDir) {
  run("chmod", ["-R", "a-w", releaseDir]);
  const marker = JSON.parse(
    await readFile(path.join(releaseDir, ".bb-vps-release.json"), "utf8"),
  );
  if (marker.complete !== true)
    throw new Error("release completion marker is invalid");
}

async function assertBootstrapInactive() {
  try {
    assertCliBootstrapInactive({
      platform: process.platform,
      uid: process.getuid(),
      port: process.env.BB_SERVER_PORT ?? DEFAULT_SERVER_PORT,
      execute: run,
    });
  } catch (error) {
    throw new CliUpdateError(
      error.message,
      CLI_UPDATE_EXIT_CODES.unsupported,
      error,
    );
  }
}

async function pruneOwnedReleases(releaseRoot, preservedTargets, keep = 3) {
  const preserved = new Set(
    preservedTargets
      .filter((target) => target && target !== "none")
      .map((target) => path.resolve(target)),
  );
  const candidates = [];
  for (const name of await readdir(releaseRoot)) {
    const releaseDir = path.join(releaseRoot, name);
    if (preserved.has(path.resolve(releaseDir))) continue;
    let marker;
    try {
      marker = JSON.parse(
        await readFile(path.join(releaseDir, ".bb-vps-release.json"), "utf8"),
      );
    } catch {
      continue;
    }
    if (marker.complete !== true || marker.commit !== name) continue;
    candidates.push({
      releaseDir,
      modifiedAt: (await stat(releaseDir)).mtimeMs,
    });
  }
  candidates.sort((left, right) => right.modifiedAt - left.modifiedAt);
  for (const candidate of candidates.slice(keep)) {
    run("chmod", ["-R", "u+w", candidate.releaseDir]);
    run("git", ["worktree", "remove", "--force", candidate.releaseDir]);
  }
}

async function reserveCandidateBuild({
  releaseRoot,
  commit,
  updatesDir,
  operationId,
}) {
  const releaseDir = path.join(releaseRoot, commit);
  try {
    const marker = JSON.parse(
      await readFile(path.join(releaseDir, ".bb-vps-release.json"), "utf8"),
    );
    if (marker.complete === true && marker.commit === commit) {
      return { releaseDir, ownerPath: null };
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  try {
    const existing = await lstat(releaseDir);
    if (existing)
      throw new Error(
        `incomplete or foreign release directory exists at ${releaseDir}`,
      );
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const ownerPath = path.join(updatesDir, `${operationId}.candidate`);
  await writeFile(
    ownerPath,
    `${JSON.stringify({ operationId, commit, releaseDir })}\n`,
    { flag: "wx", mode: 0o600 },
  );
  return { releaseDir, ownerPath };
}

export async function recoverCandidateBuild(
  { releaseRoot, operationId, ownerPath },
  runtime = {},
) {
  let owner;
  try {
    const ownerIdentity = await lstat(ownerPath);
    if (
      !ownerIdentity.isFile() ||
      ownerIdentity.isSymbolicLink() ||
      (ownerIdentity.mode & 0o777) !== 0o600 ||
      (typeof process.getuid === "function" &&
        ownerIdentity.uid !== process.getuid())
    ) {
      throw new Error(
        "candidate build owner must be a service-user file with mode 0600",
      );
    }
    owner = JSON.parse(await readFile(ownerPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  const expectedRelease = path.join(releaseRoot, owner.commit ?? "");
  if (
    owner.operationId !== operationId ||
    typeof owner.commit !== "string" ||
    !/^[0-9a-f]{40}$/u.test(owner.commit) ||
    owner.releaseDir !== expectedRelease ||
    path.dirname(expectedRelease) !== path.resolve(releaseRoot)
  ) {
    throw new Error("candidate build owner file is invalid");
  }
  let entry;
  try {
    entry = await lstat(expectedRelease);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (entry) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new Error("owned candidate release is not a directory");
    }
    let complete = false;
    try {
      const marker = JSON.parse(
        await readFile(
          path.join(expectedRelease, ".bb-vps-release.json"),
          "utf8",
        ),
      );
      complete = marker.complete === true && marker.commit === owner.commit;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (!complete) {
      if (runtime.removeCandidate) {
        await runtime.removeCandidate(expectedRelease);
      } else {
        run("chmod", ["-R", "u+w", expectedRelease], { allowFailure: true });
        const removed = run(
          "git",
          ["worktree", "remove", "--force", expectedRelease],
          { allowFailure: true },
        );
        if (removed.status !== 0) {
          await rm(expectedRelease, { recursive: true, force: true });
        }
      }
    }
  }
  await rm(ownerPath, { force: true });
  return true;
}

async function createCandidate({
  releaseRoot,
  commit,
  operationId,
  dataDir,
  stateRoot,
}) {
  const releaseDir = path.join(releaseRoot, commit);
  let reusable = false;
  try {
    const marker = JSON.parse(
      await readFile(path.join(releaseDir, ".bb-vps-release.json"), "utf8"),
    );
    reusable = marker.complete === true && marker.commit === commit;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (reusable) return releaseDir;
  try {
    const existing = await lstat(releaseDir);
    if (existing)
      throw new Error(
        `incomplete or foreign release directory exists at ${releaseDir}`,
      );
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  run("git", ["worktree", "add", "--detach", releaseDir, commit]);
  const cacheDir = path.join(stateRoot, "build-cache", operationId);
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const pnpmPath = run("/usr/bin/env", ["sh", "-c", "command -v pnpm"], {
    capture: true,
  }).stdout;
  const toolPaths = [
    path.dirname(path.dirname(await realpath(process.execPath))),
    path.dirname(pnpmPath),
    path.dirname(await realpath(pnpmPath)),
  ].filter((toolPath, index, paths) => paths.indexOf(toolPath) === index);
  await validateCandidateFetchInputs(releaseDir);
  const commands = candidateBuildCommands(dataDir, cacheDir);
  if (process.platform === "darwin")
    console.log(
      "macOS CLI builds run with your user permissions. Only build source and dependencies that you trust.",
    );
  for (const command of commands) {
    const sandbox = buildSandboxCommand({
      operationId,
      candidateDir: releaseDir,
      cacheDir,
      dataDir,
      toolPaths,
      network: candidateCommandNeedsNetwork(command),
      command,
    });
    run(sandbox.executable, sandbox.args, {
      cwd: process.platform === "darwin" ? releaseDir : undefined,
      timeoutMs: 900_000,
    });
  }
  assertCandidateNativeArchitecture(releaseDir);
  await writeFile(
    path.join(releaseDir, ".bb-vps-release.json"),
    `${JSON.stringify({ commit, complete: true })}\n`,
    { mode: 0o444 },
  );
  await makeReleaseReadOnly(releaseDir);
  return releaseDir;
}

async function readLatestOperationId(updatesDir) {
  const latestPath = path.join(updatesDir, "latest");
  return (await readFile(latestPath, "utf8")).trim();
}

async function showStatus(updatesDir, operationId) {
  const resolvedId =
    operationId === "latest"
      ? await readLatestOperationId(updatesDir)
      : operationId;
  console.log(
    JSON.stringify(await readCliOperation(updatesDir, resolvedId), null, 2),
  );
}

export async function recoverCliRelease(
  { operationId, ownerSecret, record },
  { admin, runtime },
) {
  const postActivationPhases = new Set([
    "sealed",
    "activating",
    "verifying",
    "plugins",
    "rolling-back",
    "rollback-failed",
    "releasing",
    "candidate-failed",
    "plugin-failed",
    "release-failed",
  ]);
  if (postActivationPhases.has(record.phase)) {
    if (record.previousRelease && record.previousRelease !== "none") {
      await runtime.restorePrevious(record.previousRelease);
    } else if (!ownerSecret) {
      await runtime.restoreInactive();
    } else {
      throw new CliUpdateError(
        "retained maintenance has no previous release to restore",
        CLI_UPDATE_EXIT_CODES.releaseFailed,
      );
    }
  }
  if (!ownerSecret) return;
  const status = await admin.status();
  const lease = status.lease;
  if (lease && lease.operationId !== operationId) {
    throw new CliUpdateError(
      `maintenance is owned by ${lease.operationId}, not ${operationId}`,
      CLI_UPDATE_EXIT_CODES.contention,
    );
  }
  if (lease?.phase === "draining" || lease?.phase === "sealing") {
    await admin.recover(operationId);
    return;
  }
  if (!lease) return;
  if (lease.phase !== "rolling-back" && lease.phase !== "releasing") {
    await admin.transition({
      operationId,
      ownerSecret,
      expectedPhase: lease.phase,
      phase: "rolling-back",
    });
  }
  await admin.release({
    operationId,
    ownerSecret,
    resolution: "rolled-back",
  });
}

async function recoverOperation({
  updatesDir,
  operationId,
  currentPath,
  dataDir,
  releaseRoot,
}) {
  const record = await readCliOperation(updatesDir, operationId);
  assertOperationDataDir(record, dataDir);
  await recoverCandidateBuild({
    releaseRoot,
    operationId,
    ownerPath: path.join(updatesDir, `${operationId}.candidate`),
  });
  const ownerPath = path.join(updatesDir, `${operationId}.owner`);
  let ownerSecret = null;
  try {
    ownerSecret = (await readFile(ownerPath, "utf8")).trim();
    if (!ownerSecret) {
      throw new CliUpdateError(
        "operation owner file is empty",
        CLI_UPDATE_EXIT_CODES.releaseFailed,
      );
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  let admin;
  if (ownerSecret) {
    admin = createMaintenanceAdminClient(dataDir, ownerSecret);
  }
  await recoverCliRelease(
    { operationId, ownerSecret, record },
    {
      admin,
      runtime: {
        restorePrevious: async (previousRelease) => {
          const validatedRelease = await validateOwnedCliRelease(
            releaseRoot,
            previousRelease,
          );
          await atomicCurrentSwitch(currentPath, validatedRelease);
          serviceAction("restart");
          assertCurrentReleaseTarget(
            await readlink(currentPath),
            validatedRelease,
          );
          await verifyServiceProcessRelease(validatedRelease);
          await waitForHealth(healthUrl());
          if (admin) {
            await waitForRuntimeIdentity(admin, validatedRelease, [], true);
          }
        },
        restoreInactive: async () => {
          serviceAction("stop");
          await rm(currentPath, { force: true });
        },
      },
    },
  );
  if (ownerSecret) {
    await rm(ownerPath, { force: true });
  }
  console.log(`Recovered maintenance operation ${operationId}`);
}

export async function updateLocalCli(argv) {
  const options = parseCliUpdateArgs(argv);
  assertSupportedHost(process.platform, process.arch);
  const homeDir = os.homedir();
  if (process.env.BB_SERVER_PORT === undefined) {
    try {
      const port = resolveCliServicePort(
        process.env,
        await readFile(
          path.join(homeDir, ".config", "bb-local", "environment"),
          "utf8",
        ),
      );
      if (port !== undefined) process.env.BB_SERVER_PORT = port;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  const dataDir = await resolveCliDataDir(options, homeDir);
  if (!path.isAbsolute(dataDir))
    throw new CliUpdateError(
      "BB data directory must be absolute",
      CLI_UPDATE_EXIT_CODES.usage,
    );
  const stateRoot = path.join(homeDir, ".local", "state", "bb-local");
  const updatesDir = path.join(stateRoot, "updates");
  const releaseRoot = path.join(
    homeDir,
    ".local",
    "share",
    "bb-local",
    "releases",
  );
  const currentPath = path.join(
    homeDir,
    ".local",
    "share",
    "bb-local",
    "current",
  );
  await mkdir(updatesDir, { recursive: true, mode: 0o700 });
  if (options.status) return showStatus(updatesDir, options.status);
  if (options.recover) {
    try {
      return await recoverOperation({
        updatesDir,
        operationId: options.recover,
        currentPath,
        dataDir,
        releaseRoot,
      });
    } catch (error) {
      throw asCliRecoveryError(error);
    }
  }
  if (options.pluginsOnly)
    return syncCliPluginsOnly({
      dataDir,
      currentPath,
      releaseRoot,
      otherPlugins: options.otherPlugins,
    });
  const operationId =
    process.env.BB_CLI_OPERATION_ID ??
    process.env.BB_VPS_OPERATION_ID ??
    randomUUID();
  const store = await createCliOperationStore({ updatesDir, operationId });
  await writeFile(path.join(updatesDir, "latest"), `${operationId}\n`, {
    mode: 0o600,
  });
  await store.transition("validating", { dataDir });
  let branch;
  let commit;
  let previousForkHead;
  let remotes;
  let upstreamRef;
  let externalPlugins = [];
  let pluginCli = null;
  const executeWithDataDir = withDataDir(run, dataDir);
  const candidatePluginCli = () =>
    pluginCli ??
    path.join(candidateDir, "packages", "bb-app", "host-daemon", "dist", "bb");
  try {
    branch = requireCleanPrimary();
    assertPushBranch(branch, forkBranch, options.push);
    remotes = activeRemotes();
    await validateToolchain(releaseRoot);
    if (process.platform === "linux")
      run("systemctl", ["--user", "show-environment"], {
        capture: true,
        timeoutMs: 10_000,
      });
    else
      cliServiceStatus({
        platform: process.platform,
        uid: process.getuid(),
        execute: run,
      });
    run("git", ["fetch", remotes.upstream, upstreamBranch]);
    run("git", ["fetch", remotes.fork, forkBranch]);
    upstreamRef = `${remotes.upstream}/${upstreamBranch}`;
    const behind = Number(
      gitOutput(["rev-list", "--count", `HEAD..${upstreamRef}`]),
    );
    const patchesBefore = Number(
      gitOutput(["rev-list", "--count", `${upstreamRef}..HEAD`]),
    );
    console.log(
      `Branch ${branch}: ${behind} upstream commit(s), ${patchesBefore} local patch commit(s)`,
    );
    console.log(`BB data directory: ${dataDir}`);
    console.log(
      `Maintenance socket: ${path.join(dataDir, "admin", "maintenance.sock")}`,
    );
    if (options.check) {
      await store.transition("complete", {
        checkedOnly: true,
        branch,
        upstreamRef,
      });
      return;
    }
    const previousForkHeadResult = run(
      "git",
      ["rev-parse", "--verify", `refs/remotes/${remotes.fork}/${forkBranch}`],
      { allowFailure: true, capture: true },
    );
    previousForkHead =
      previousForkHeadResult.status === 0
        ? previousForkHeadResult.stdout
        : null;
    if (
      run("git", ["merge-base", "--is-ancestor", upstreamRef, "HEAD"], {
        allowFailure: true,
      }).status !== 0
    ) {
      run("git", ["rebase", upstreamRef]);
    }
    requireCleanPrimary();
    commit = gitOutput(["rev-parse", "HEAD"]);
    await validateToolchain(releaseRoot);
    if (options.plugins && !options.stageOnly && !options.bootstrap) {
      externalPlugins = await resolveExternalPlugins(externalPluginCollections);
      pluginCli = await resolveExplicitCli();
      console.log(
        `External plugin(s) to synchronize: ${externalPlugins
          .map((plugin) => plugin.id)
          .join(", ")}`,
      );
    }
    await store.transition("validating", {
      branch,
      upstreamRef,
      previousForkHead,
      commit,
      dataDir,
    });
  } catch (error) {
    await store.transition("validation-failed", {
      dataDir,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new CliUpdateError(
      "CLI update validation failed",
      CLI_UPDATE_EXIT_CODES.usage,
      error,
    );
  }
  let candidateReservation;
  try {
    candidateReservation = await reserveCandidateBuild({
      releaseRoot,
      commit,
      updatesDir,
      operationId,
    });
  } catch (error) {
    await store.transition("build-failed", {
      candidateRelease: path.join(releaseRoot, commit),
      error: error instanceof Error ? error.message : String(error),
    });
    throw new CliUpdateError(
      "CLI candidate reservation failed",
      CLI_UPDATE_EXIT_CODES.usage,
      error,
    );
  }
  await store.transition("building", {
    candidateRelease: candidateReservation.releaseDir,
  });
  let candidateDir;
  try {
    await mkdir(releaseRoot, { recursive: true, mode: 0o700 });
    candidateDir = await createCandidate({
      releaseRoot,
      commit,
      operationId,
      dataDir,
      stateRoot,
    });
    if (candidateReservation.ownerPath) {
      await rm(candidateReservation.ownerPath, { force: true });
    }
  } catch (error) {
    await store.transition("build-failed", {
      candidateRelease: commit,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new CliUpdateError(
      "CLI candidate build failed",
      CLI_UPDATE_EXIT_CODES.usage,
      error,
    );
  }
  if (options.stageOnly) {
    await store.transition("complete", {
      candidateRelease: candidateDir,
      stagedOnly: true,
    });
    return;
  }
  let previousRelease;
  try {
    previousRelease = await validateOwnedCliRelease(
      releaseRoot,
      await readlink(currentPath),
    );
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    previousRelease = "none";
  }
  if (!options.bootstrap && previousRelease === "none") {
    throw new CliUpdateError(
      "No active release exists. Install the CLI service and rerun with --bootstrap.",
      CLI_UPDATE_EXIT_CODES.unsupported,
    );
  }
  let ownerPath;
  if (options.bootstrap) {
    await assertBootstrapInactive();
    const bootstrapAdmin = createMaintenanceAdminClient(dataDir, null);
    await activateBootstrapRelease(
      { candidateRelease: candidateDir, previousRelease },
      {
        runtime: {
          reportPhase: (phase) =>
            store.transition(phase, {
              candidateRelease: candidateDir,
              previousRelease,
            }),
          switchCurrent: (target) => atomicCurrentSwitch(currentPath, target),
          start: async () => serviceAction("start"),
          verify: async (expectedRelease) => {
            if ((await readlink(currentPath)) !== expectedRelease) {
              throw new Error(
                "current release target changed during verification",
              );
            }
            await verifyServiceProcessRelease(expectedRelease);
            await waitForHealth(healthUrl());
            await waitForRuntimeIdentity(
              bootstrapAdmin,
              expectedRelease,
              [],
              true,
            );
          },
          restorePrevious: async (target) => {
            await atomicCurrentSwitch(currentPath, target);
            serviceAction("restart");
            assertCurrentReleaseTarget(await readlink(currentPath), target);
            await verifyServiceProcessRelease(target);
            await waitForHealth(healthUrl());
          },
          restoreInactive: async () => {
            serviceAction("stop");
            await rm(currentPath, { force: true });
          },
          reportFailure: (error) =>
            store.transition("candidate-failed", {
              candidateRelease: candidateDir,
              previousRelease,
              error: error instanceof Error ? error.message : String(error),
            }),
        },
      },
    );
  } else {
    const ownerSecret = randomBytes(32).toString("base64url");
    ownerPath = path.join(updatesDir, `${operationId}.owner`);
    await writeFile(ownerPath, `${ownerSecret}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    const admin = createMaintenanceAdminClient(dataDir, ownerSecret);
    try {
      await waitForRuntimeIdentity(admin, previousRelease, [], true);
    } catch (error) {
      throw new CliUpdateError(
        "The running release has no compatible maintenance socket. Stop the installed CLI service and rerun with --bootstrap.",
        CLI_UPDATE_EXIT_CODES.unsupported,
        error,
      );
    }
    await store.transition("draining", {
      candidateRelease: candidateDir,
      previousRelease,
    });
    try {
      await activateCliRelease(
        {
          operationId,
          ownerSecret,
          reason: `activate ${commit}`,
          ttlMs: defaultTtlMs,
          candidateRelease: candidateDir,
          previousRelease,
          allowActiveWork: options.allowActiveWork,
          plugins: options.plugins,
        },
        {
          admin,
          runtime: {
            switchCurrent: (target) => atomicCurrentSwitch(currentPath, target),
            restart: async () => serviceAction("restart"),
            waitForAdmin: (expectedRelease) =>
              waitForRuntimeIdentity(admin, expectedRelease),
            verify: async (identity, expectedHostIds) => {
              if ((await readlink(currentPath)) !== identity)
                throw new Error(
                  "current release target changed during verification",
                );
              await verifyServiceProcessRelease(identity);
              await waitForHealth(healthUrl());
              await waitForRuntimeIdentity(admin, identity, expectedHostIds);
              await admin.status();
            },
            confirmActiveWork,
            reportPhase: (phase) =>
              store.transition(phase, {
                candidateRelease: candidateDir,
                previousRelease,
              }),
            installPlugins: async () => {
              await assertVbbServer();
              syncCliPlugins(
                {
                  cli: candidatePluginCli(),
                  plugins: externalPlugins,
                  collections: externalPluginCollections,
                },
                executeWithDataDir,
              );
            },
          },
        },
      );
    } catch (error) {
      const phase =
        error instanceof CliUpdateError && error.operationPhase
          ? error.operationPhase
          : error instanceof CliUpdateError &&
              error.exitCode === CLI_UPDATE_EXIT_CODES.rollbackFailed
            ? "rollback-failed"
            : error instanceof CliUpdateError &&
                error.exitCode === CLI_UPDATE_EXIT_CODES.releaseFailed
              ? "release-failed"
              : error instanceof CliUpdateError &&
                  error.exitCode === CLI_UPDATE_EXIT_CODES.activeWork
                ? "active-work-refused"
                : "candidate-failed";
      await store.transition(phase, {
        candidateRelease: candidateDir,
        previousRelease,
        error: error instanceof Error ? error.message : String(error),
      });
      if (
        error instanceof CliUpdateError &&
        (error.exitCode === CLI_UPDATE_EXIT_CODES.activeWork ||
          error.exitCode === CLI_UPDATE_EXIT_CODES.candidateRolledBack)
      ) {
        await rm(ownerPath, { force: true });
      }
      throw error;
    }
  }
  if (ownerPath) await rm(ownerPath, { force: true });
  await store.transition("pruning", {
    candidateRelease: candidateDir,
    previousRelease,
  });
  try {
    await pruneOwnedReleases(releaseRoot, [candidateDir, previousRelease]);
  } catch (error) {
    await store.transition("prune-failed", {
      candidateRelease: candidateDir,
      previousRelease,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new CliUpdateError(
      "local release pruning failed before fork push",
      CLI_UPDATE_EXIT_CODES.releaseFailed,
      error,
    );
  }
  if (options.push) {
    await store.transition("pushing", {
      candidateRelease: candidateDir,
      previousRelease,
    });
    try {
      run("git", pushArguments(previousForkHead, remotes.fork, forkBranch));
    } catch (error) {
      await store.transition("push-failed", {
        candidateRelease: candidateDir,
        previousRelease,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new CliUpdateError(
        `local activation succeeded but fork push failed; retry: git ${pushArguments(previousForkHead, remotes.fork, forkBranch).join(" ")}`,
        CLI_UPDATE_EXIT_CODES.pushFailed,
        error,
      );
    }
  }
  await store.transition("complete", {
    candidateRelease: candidateDir,
    previousRelease,
  });
  console.log(`bb local CLI activated release ${commit}`);
  if (options.plugins && options.otherPlugins && !options.bootstrap) {
    await assertVbbServer();
    await updateOtherPlugins(
      seededPluginIds(externalPlugins),
      cliOtherPluginsOptions(candidatePluginCli(), executeWithDataDir),
    );
  }
}

export async function runUnderFlock(argv) {
  assertSupportedHost(process.platform, process.arch);
  const options = parseCliUpdateArgs(argv);
  if (options.status !== undefined) return updateLocalCli(argv);
  const lockPath =
    process.platform === "darwin" ? "/usr/bin/lockf" : "/usr/bin/flock";
  if (
    run("/usr/bin/test", ["-x", lockPath], { allowFailure: true }).status !== 0
  ) {
    throw new CliUpdateError(
      `The CLI update lock is unavailable: ${lockPath}`,
      CLI_UPDATE_EXIT_CODES.unsupported,
    );
  }
  if (
    process.env.BB_CLI_UPDATE_LOCKED === "1" ||
    process.env.BB_VPS_UPDATE_LOCKED === "1"
  )
    return updateLocalCli(argv);
  const stateRoot = path.join(os.homedir(), ".local", "state", "bb-local");
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  const operationId = randomUUID();
  const lock = cliLockCommand({
    platform: process.platform,
    lockPath: path.join(stateRoot, "update.lock"),
    nodePath: process.execPath,
    scriptPath: fileURLToPath(import.meta.url),
    argv,
  });
  const result = spawnSync(lock.executable, lock.args, {
    env: {
      ...process.env,
      BB_CLI_UPDATE_LOCKED: "1",
      BB_CLI_OPERATION_ID: operationId,
    },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status === FLOCK_CONTENTION_STATUS) {
    let runningOperation = "unknown";
    try {
      runningOperation = await readLatestOperationId(
        path.join(stateRoot, "updates"),
      );
    } catch {}
    throw new CliUpdateError(
      `Another CLI update holds the lock. Latest recorded operation: ${runningOperation}`,
      CLI_UPDATE_EXIT_CODES.contention,
    );
  }
  process.exitCode = result.status ?? 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runUnderFlock(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode =
      error instanceof CliUpdateError
        ? error.exitCode
        : CLI_UPDATE_EXIT_CODES.usage;
  });
}
