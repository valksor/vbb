import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireDaemonLock, DAEMON_LOCK_FILE_NAME } from "./lock.js";

const OTHER_PRODUCT_LOCK_FILE_NAME = "daemon.lock";
const quietLogger = { warn: () => undefined, error: () => undefined };

describe("vbb daemon lock on a shared data dir", () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "vbb-daemon-lock-"));
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it("uses its own lock file name", () => {
    expect(DAEMON_LOCK_FILE_NAME).toBe("vbb-daemon.lock");
  });

  it("starts while another product's daemon holds daemon.lock", async () => {
    const otherLockPath = path.join(dataDir, OTHER_PRODUCT_LOCK_FILE_NAME);
    await fs.writeFile(otherLockPath, "");
    const releaseOther = await lockfile.lock(otherLockPath, {
      realpath: false,
      lockfilePath: `${otherLockPath}.lock`,
    });
    try {
      const release = await acquireDaemonLock(dataDir, {
        logger: quietLogger,
        retries: 0,
      });
      await release();
    } finally {
      await releaseOther();
    }
  });

  it("still refuses a second vbb daemon on the same data dir", async () => {
    const release = await acquireDaemonLock(dataDir, { logger: quietLogger });
    try {
      await expect(
        acquireDaemonLock(dataDir, { logger: quietLogger, retries: 0 }),
      ).rejects.toMatchObject({ code: "ELOCKED" });
    } finally {
      await release();
    }
  });
});
