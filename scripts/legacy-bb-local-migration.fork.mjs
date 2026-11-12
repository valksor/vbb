import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";

export const LEGACY_BB_LOCAL_APP_NAME = "bb Local";
export const LEGACY_BB_LOCAL_BUNDLE_ID = "dev.bb.desktop.local";
export const LEGACY_USER_DATA_FILE_NAMES = [
  "window-state.json",
  "server-target.json",
];

const LEGACY_LAUNCHER_MARKER =
  "Written by bb: runs the bb command of the bb installed on this computer.";
const MAX_LAUNCHER_BYTES = 64 * 1024;

export const LEGACY_LINKS_REMOVED_HINT =
  "Removed the bb command that pointed into bb Local. Official bb restores `~/.bb/bin/bb` when it next starts. To put `bb` back on your PATH, open bb → Settings → General → Command line → Install.";

export function parseLauncherPaths(text) {
  if (!text.includes(LEGACY_LAUNCHER_MARKER)) return [];
  const values = [];
  for (const line of text.split("\n")) {
    const match = /^(?:runtime|entry)=(.*)$/u.exec(line.trim());
    if (match === null) continue;
    values.push(unquoteShellWord(match[1]));
  }
  return values;
}

function unquoteShellWord(word) {
  let result = "";
  const pattern = /'([^']*)'|"([^"]*)"|([^'"]+)/gu;
  for (const part of word.matchAll(pattern)) {
    result += part[1] ?? part[2] ?? part[3];
  }
  return result;
}

async function canonicalPath(target) {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

function isInside(directory, candidate) {
  const relative = path.relative(directory, candidate);
  return (
    relative !== "" &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  );
}

export async function launcherPointsInto(file, appBundle) {
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  const bundle = await canonicalPath(appBundle);
  if (info.isSymbolicLink()) {
    const target = path.resolve(path.dirname(file), await readlink(file));
    return isInside(bundle, await canonicalPath(target));
  }
  if (!info.isFile() || info.size > MAX_LAUNCHER_BYTES) return false;
  const values = parseLauncherPaths(await readFile(file, "utf8"));
  for (const value of values) {
    if (isInside(bundle, await canonicalPath(value))) return true;
  }
  return false;
}

export async function findLegacyLauncherFiles({ appBundle, dataDir, homeDir }) {
  const candidates = [
    path.join(dataDir, "bin", "bb"),
    path.join(homeDir, ".local", "bin", "bb"),
  ];
  const found = [];
  for (const candidate of candidates) {
    if (await launcherPointsInto(candidate, appBundle)) found.push(candidate);
  }
  return found;
}

export async function copyLegacyUserData({ appSupportDir, fromName, toName }) {
  const copied = [];
  const source = path.join(appSupportDir, fromName);
  const target = path.join(appSupportDir, toName);
  for (const name of LEGACY_USER_DATA_FILE_NAMES) {
    const from = path.join(source, name);
    const to = path.join(target, name);
    try {
      await stat(from);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    try {
      await stat(to);
      continue;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await mkdir(target, { recursive: true });
    await copyFile(from, to);
    copied.push(name);
  }
  return copied;
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export async function migrateLegacyBbLocal({
  appBundle,
  appSupportDir,
  dataDir,
  homeDir,
  log = console.log,
  now = new Date(),
  quit,
  toName,
}) {
  if (!(await exists(appBundle))) return { migrated: false };
  const launchers = await findLegacyLauncherFiles({
    appBundle,
    dataDir,
    homeDir,
  });
  await quit();
  const stamp = now.toISOString().replace(/[:.]/gu, "-");
  const trashed = path.join(homeDir, ".Trash", `bb-local-legacy-${stamp}.app`);
  await mkdir(path.dirname(trashed), { recursive: true });
  await rename(appBundle, trashed);
  log(`Moved the old ${LEGACY_BB_LOCAL_APP_NAME} app to ${trashed}`);
  for (const launcher of launchers) await rm(launcher, { force: true });
  if (launchers.length > 0) log(LEGACY_LINKS_REMOVED_HINT);
  const copied = await copyLegacyUserData({
    appSupportDir,
    fromName: LEGACY_BB_LOCAL_APP_NAME,
    toName,
  });
  if (copied.length > 0) {
    log(`Copied ${copied.join(", ")} from ${LEGACY_BB_LOCAL_APP_NAME} to ${toName}`);
  }
  return { copied, launchers, migrated: true, trashed };
}
