import { readBbAppRuntimeFile } from "./app-runtime-file.js";
import { BRAND_CLI } from "./brand.fork.js";
import { isProcessRunning } from "./verified-process-stop.js";

export async function assertNoRunningBb(dataDir: string): Promise<void> {
  const runtime = await readBbAppRuntimeFile(dataDir);
  if (runtime !== null && isProcessRunning(runtime.pid)) {
    throw new Error(
      `bb is running from ${dataDir} (pid ${String(runtime.pid)}). Stop it with ${BRAND_CLI} stop or quit the desktop app, then try again.`,
    );
  }
}
