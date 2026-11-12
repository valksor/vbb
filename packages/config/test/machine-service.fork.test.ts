import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertMachineServiceOwnedByBrand,
  formatUnmarkedMachineServiceMessage,
  hasMachineServiceProductMarker,
} from "../src/machine-service.fork.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { force: true, recursive: true });
  }
});

const LAUNCHD_VBB =
  "<plist><dict><key>EnvironmentVariables</key><dict><key>BB_DATA_DIR</key><string>/d</string><key>BB_PRODUCT</key><string>vbb</string></dict></dict></plist>";
const LAUNCHD_OFFICIAL =
  "<plist><dict><key>EnvironmentVariables</key><dict><key>BB_DATA_DIR</key><string>/d</string></dict></dict></plist>";
const SYSTEMD_VBB =
  '[Service]\nEnvironment="BB_DATA_DIR=/d"\nEnvironment="BB_PRODUCT=vbb"\n';
const SYSTEMD_OFFICIAL = '[Service]\nEnvironment="BB_DATA_DIR=/d"\n';

describe("machine service product marker", () => {
  it("recognises the marker in launchd and systemd definitions", () => {
    expect(hasMachineServiceProductMarker(LAUNCHD_VBB)).toBe(true);
    expect(hasMachineServiceProductMarker(SYSTEMD_VBB)).toBe(true);
    expect(hasMachineServiceProductMarker(LAUNCHD_OFFICIAL)).toBe(false);
    expect(hasMachineServiceProductMarker(SYSTEMD_OFFICIAL)).toBe(false);
    expect(
      hasMachineServiceProductMarker(
        '[Service]\nEnvironment="BB_PRODUCT=other"\n',
      ),
    ).toBe(false);
  });

  it("refuses an unmarked service with the exact message and accepts a marked one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vbb-service-"));
    tempDirs.push(dir);
    const official = join(dir, "official.service");
    const ours = join(dir, "ours.service");
    await writeFile(official, SYSTEMD_OFFICIAL);
    await writeFile(ours, SYSTEMD_VBB);

    await expect(
      assertMachineServiceOwnedByBrand({
        dataDir: "/data/dir",
        serviceFile: official,
      }),
    ).rejects.toThrow(
      "A machine service vbb did not write (official bb or an older build) uses this data dir (/data/dir). Remove it there first, or use a separate data dir.",
    );
    await expect(
      assertMachineServiceOwnedByBrand({
        dataDir: "/data/dir",
        serviceFile: ours,
      }),
    ).resolves.toBeUndefined();
    expect(formatUnmarkedMachineServiceMessage("/x")).toContain("(/x)");
  });
});
