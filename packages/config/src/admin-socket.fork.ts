import { existsSync } from "node:fs";
import { connect } from "node:net";
import { resolveAdminSocketPaths, withUnixSocketAddress } from "./admin-socket.js";
import { BRAND_CLI } from "./brand.fork.js";

export function adminSocketAnswers(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const socket = withUnixSocketAddress(socketPath, (address) =>
      connect(address),
    );
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") {
        resolve(false);
        return;
      }
      reject(error);
    });
  });
}

export function formatDataDirInUse(dataDir: string): string {
  return `Another server is using this data directory (${dataDir}). Quit it first, then start ${BRAND_CLI}.`;
}

export async function findServerUsingDataDir(
  dataDir: string,
): Promise<string | null> {
  const { socketPath } = resolveAdminSocketPaths(dataDir);
  if (!existsSync(socketPath)) {
    return null;
  }
  try {
    return (await adminSocketAnswers(socketPath))
      ? formatDataDirInUse(dataDir)
      : null;
  } catch {
    return null;
  }
}
