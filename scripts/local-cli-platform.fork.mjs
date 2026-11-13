import path from "node:path";
import { realpath } from "node:fs/promises";

export const CLI_LAUNCHD_LABEL = "app.vbb.local-cli";

function xml(value) {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)) {
    throw new Error("CLI service environment is invalid: control character");
  }
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function parseCliServiceEnvironment(content) {
  const result = Object.create(null);
  const lines = content.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || /^\s*[#;]/u.test(line)) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(line);
    if (!match)
      throw new Error("CLI service environment is invalid: malformed record");
    let source = match[2].trimStart();
    const quote = source[0] === '"' || source[0] === "'" ? source[0] : null;
    if (quote) source = source.slice(1);
    let value = "";
    let closed = !quote;
    for (let position = 0; ; position += 1) {
      if (position >= source.length) {
        if (!quote) break;
        if (index + 1 >= lines.length)
          throw new Error(
            "CLI service environment is invalid: malformed quoted value",
          );
        value += "\n";
        source = lines[++index];
        position = -1;
        continue;
      }
      const character = source[position];
      if (quote && character === quote) {
        if (source.slice(position + 1).trim())
          throw new Error(
            "CLI service environment is invalid: malformed quoted value",
          );
        closed = true;
        break;
      }
      if (character === "\\" && quote !== "'") {
        if (position + 1 === source.length) {
          if (index + 1 >= lines.length)
            throw new Error(
              "CLI service environment is invalid: malformed escape",
            );
          source = lines[++index];
          position = -1;
          continue;
        }
        const next = source[++position];
        value += quote === '"' && !'"\\$`'.includes(next) ? `\\${next}` : next;
      } else value += character;
    }
    if (!closed || value.includes("\0"))
      throw new Error("CLI service environment is invalid: control character");
    if (!quote) value = value.trimEnd();
    result[match[1]] = value;
  }
  return result;
}

export function resolveCliServicePort(environment, content) {
  return (
    environment.BB_SERVER_PORT ??
    parseCliServiceEnvironment(content).BB_SERVER_PORT
  );
}

export function createCliLaunchdPlist({
  homeDir,
  dataDir,
  stateDir,
  nodePath,
  environment,
}) {
  for (const value of [homeDir, dataDir, stateDir, nodePath]) {
    if (!path.isAbsolute(value) || /[\r\n\u0000]/u.test(value))
      throw new Error("CLI service paths must be absolute single-line paths.");
  }
  const current = path.join(homeDir, ".local/share/bb-local/current");
  const args = [
    nodePath,
    path.join(current, "packages/bb-app/dist/bb-app.js"),
    "--data-dir",
    dataDir,
    "--server-bind-host",
    "127.0.0.1",
  ];
  const env = { ...environment, BB_DATA_DIR: dataDir };
  const strings = args.map((arg) => `<string>${xml(arg)}</string>`).join("\n");
  const variables = Object.entries(env)
    .map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) || typeof value !== "string")
        throw new Error("CLI service environment is invalid: malformed record");
      return `<key>${xml(key)}</key><string>${xml(value)}</string>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>${CLI_LAUNCHD_LABEL}</string>\n<key>ProgramArguments</key><array>${strings}</array>\n<key>WorkingDirectory</key><string>${xml(current)}</string>\n<key>EnvironmentVariables</key><dict>${variables}</dict>\n<key>StandardOutPath</key><string>${xml(path.join(stateDir, "stdout.log"))}</string>\n<key>StandardErrorPath</key><string>${xml(path.join(stateDir, "stderr.log"))}</string>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n</dict></plist>\n`;
}

function serviceResult(execute, command, args) {
  const result = execute(command, args, { capture: true, allowFailure: true });
  if (result.status !== 0)
    throw new Error(
      `CLI service command failed: ${command} exited ${result.status}`,
    );
  return result;
}

export function cliServiceStatus({ platform, uid, execute }) {
  if (platform === "linux") {
    const result = execute(
      "systemctl",
      [
        "--user",
        "show",
        "bb-local.service",
        "--property",
        "MainPID",
        "--value",
      ],
      { capture: true, allowFailure: true, timeoutMs: 10_000 },
    );
    if (result.status !== 0 || !/^\d+$/u.test(result.stdout))
      throw new Error("CLI service status is invalid: systemctl response");
    return { registered: true, pid: Number(result.stdout) || null };
  }
  const result = execute(
    "launchctl",
    ["print", `gui/${uid}/${CLI_LAUNCHD_LABEL}`],
    { capture: true, allowFailure: true, timeoutMs: 10_000 },
  );
  if (
    result.status === 113 &&
    /Could not find service/u.test(result.stderr ?? "")
  )
    return { registered: false, pid: null };
  if (result.status !== 0)
    throw new Error(
      `CLI service command failed: launchctl exited ${result.status}`,
    );
  const state = /^\s*state = ([^\r\n]+?)\s*$/mu.exec(result.stdout)?.[1];
  const rawPid = /^\s*pid = (\d+)\s*$/mu.exec(result.stdout)?.[1];
  if (
    ![
      "running",
      "not running",
      "waiting",
      "exited",
      "spawn scheduled",
      "throttled",
      "initializing",
    ].includes(state) ||
    (state === "running" && (!rawPid || Number(rawPid) === 0))
  )
    throw new Error("CLI service status is invalid: launchctl response");
  return { registered: true, pid: rawPid ? Number(rawPid) : null };
}

export function controlCliService({
  platform,
  uid,
  plistPath,
  action,
  execute,
}) {
  if (platform === "linux")
    return serviceResult(execute, "systemctl", [
      "--user",
      action,
      "bb-local.service",
    ]);
  const domain = `gui/${uid}`;
  const status = cliServiceStatus({ platform, uid, execute });
  if ((action === "stop" || action === "restart") && status.registered) {
    serviceResult(execute, "launchctl", [
      "bootout",
      `${domain}/${CLI_LAUNCHD_LABEL}`,
    ]);
  }
  if (action === "stop") return;
  if (action === "restart" || !status.registered) {
    serviceResult(execute, "launchctl", ["bootstrap", domain, plistPath]);
    return;
  }
  if (status.pid === null)
    serviceResult(execute, "launchctl", [
      "kickstart",
      `${domain}/${CLI_LAUNCHD_LABEL}`,
    ]);
}

export async function cliProcessCwd({
  platform,
  pid,
  execute,
  resolveRealpath = realpath,
}) {
  if (!Number.isSafeInteger(pid) || pid <= 0)
    throw new Error("CLI service has no running main process.");
  if (platform === "linux") return resolveRealpath(`/proc/${pid}/cwd`);
  const result = execute(
    "/usr/sbin/lsof",
    ["-a", "-p", String(pid), "-d", "cwd", "-Fn"],
    { capture: true, allowFailure: true },
  );
  if (result.status !== 0)
    throw new Error(
      `CLI service process does not match the expected release: lsof exited ${result.status}`,
    );
  const lines = result.stdout.split("\n");
  const names = lines.filter((line) => line.startsWith("n"));
  if (
    !lines.includes(`p${pid}`) ||
    !lines.includes("fcwd") ||
    names.length !== 1 ||
    !path.isAbsolute(names[0].slice(1))
  )
    throw new Error("CLI service status is invalid: lsof response");
  return resolveRealpath(names[0].slice(1));
}

export function cliPortHasListener({ platform, port, execute }) {
  if (!/^\d+$/u.test(String(port)) || Number(port) < 1 || Number(port) > 65535)
    throw new Error("CLI service status is invalid: port");
  if (platform === "linux") {
    const result = serviceResult(execute, "ss", [
      "-ltn",
      "sport",
      "=",
      `:${port}`,
    ]);
    const lines = result.stdout.split("\n");
    if (!/^State\s/u.test(lines[0]))
      throw new Error("CLI service status is invalid: ss response");
    return lines.length > 1;
  }
  const result = execute(
    "/usr/sbin/lsof",
    ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpn"],
    { capture: true, allowFailure: true },
  );
  if (result.status === 1 && !result.stdout && !result.stderr) return false;
  if (result.status !== 0)
    throw new Error(`CLI service command failed: lsof exited ${result.status}`);
  if (!/^p\d+$/mu.test(result.stdout) || !/^n.+$/mu.test(result.stdout))
    throw new Error("CLI service status is invalid: lsof response");
  return true;
}

export function cliLockCommand({
  platform,
  lockPath,
  nodePath,
  scriptPath,
  argv,
}) {
  if (platform === "linux")
    return {
      executable: "/usr/bin/flock",
      args: ["-n", "-E", "75", lockPath, nodePath, scriptPath, ...argv],
    };
  if (platform === "darwin")
    return {
      executable: "/usr/bin/lockf",
      args: ["-k", "-t", "0", lockPath, nodePath, scriptPath, ...argv],
    };
  throw new Error("The CLI update lock is unavailable: unsupported platform");
}

export function assertCliBootstrapInactive({ platform, uid, port, execute }) {
  let active;
  if (platform === "linux") {
    const service = execute(
      "systemctl",
      ["--user", "is-active", "bb-local.service"],
      { allowFailure: true, capture: true },
    );
    if (
      service.status !== 0 &&
      !(
        service.status === 3 &&
        ["inactive", "failed"].includes(service.stdout) &&
        !service.stderr
      )
    )
      throw new Error(
        `Bootstrap could not verify an inactive host: systemctl state ${service.stdout || "(empty)"}, status ${service.status}`,
      );
    active = service.status === 0;
  } else {
    if (cliServiceStatus({ platform, uid, execute }).registered)
      throw new Error(
        "Bootstrap requires the macOS CLI service to be unloaded.",
      );
    active = false;
  }
  if (active)
    throw new Error("Bootstrap requires the CLI service to be inactive.");
  const processes = execute(
    "pgrep",
    ["-f", "packages/bb-app/dist/bb-app\\.js|(^|/)bb-server( |$)"],
    { allowFailure: true, capture: true },
  );
  if (processes.status === 0)
    throw new Error(
      `Bootstrap found a running BB process: ${processes.stdout}`,
    );
  if (processes.status !== 1 || processes.stdout || processes.stderr)
    throw new Error(
      `Bootstrap could not verify an inactive host: pgrep exited ${processes.status}`,
    );
  if (cliPortHasListener({ platform, port, execute }))
    throw new Error("Bootstrap found an existing BB server-port listener.");
}
