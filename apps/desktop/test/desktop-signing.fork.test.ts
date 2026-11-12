import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  desktopSignedBuildFlag,
  listSignedArtifacts,
  verifyBuiltDesktopSignature,
  verifySignedDesktopBuild,
} from "../scripts/desktop-signing.fork.mjs";

const MAC_ENV = {
  APPLE_ID: "id",
  APPLE_APP_SPECIFIC_PASSWORD: "pw",
  APPLE_TEAM_ID: "team",
  CSC_KEY_PASSWORD: "pw",
  CSC_LINK: "link",
};
const WINDOWS_ENV = { WIN_CSC_KEY_PASSWORD: "pw", WIN_CSC_LINK: "link" };

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((dir) => rm(dir, { force: true, recursive: true })),
  );
});

describe("desktopSignedBuildFlag", () => {
  it("sets the flag in macOS environment mode", () => {
    expect(desktopSignedBuildFlag(MAC_ENV, "darwin")).toBe("1");
  });

  it("sets the flag in Windows environment mode", () => {
    expect(desktopSignedBuildFlag(WINDOWS_ENV, "win32")).toBe("1");
  });

  it.each([
    ["no secrets", {}, "darwin"],
    ["keychain mode (a named identity only)", { CSC_NAME: "Dev ID" }, "darwin"],
    ["incomplete macOS secrets", { CSC_LINK: "link" }, "darwin"],
    ["blank macOS secret", { ...MAC_ENV, CSC_LINK: "  " }, "darwin"],
    ["Windows secrets on macOS", WINDOWS_ENV, "darwin"],
    ["no Windows secrets", {}, "win32"],
    ["macOS secrets on Linux", MAC_ENV, "linux"],
    ["Windows secrets on Linux", WINDOWS_ENV, "linux"],
    ["a local build with secrets", { ...MAC_ENV, BB_DESKTOP_LOCAL_BUILD: "1" }, "darwin"],
  ] as const)("leaves the flag off for %s", (_name, env, platform) => {
    expect(desktopSignedBuildFlag(env, platform)).toBe("0");
  });
});

describe("verifyBuiltDesktopSignature", () => {
  it("passes when codesign verifies the macOS app", async () => {
    const calls: Array<[string, string[]]> = [];

    const failures = await verifyBuiltDesktopSignature({
      list: async () => ["/release/mac-arm64/vbb.app"],
      platform: "darwin",
      productName: "vbb",
      releaseDir: "/release",
      run: (command, args) => {
        calls.push([command, args]);
        return {
          output:
            args[0] === "-dv"
              ? "Authority=Developer ID Application: Example (TEAM123456)\nAuthority=Developer ID Certification Authority\nTeamIdentifier=TEAM123456"
              : "",
          status: 0,
        };
      },
    });

    expect(failures).toEqual([]);
    expect(calls).toEqual([
      [
        "codesign",
        ["--verify", "--deep", "--strict", "/release/mac-arm64/vbb.app"],
      ],
      ["codesign", ["-dv", "--verbose=4", "/release/mac-arm64/vbb.app"]],
    ]);
  });

  it.each([
    ["an ad hoc signature", "Signature=adhoc\nTeamIdentifier=not set"],
    [
      "a development certificate",
      "Authority=Apple Development: Someone (ABC123)\nAuthority=Apple Worldwide Developer Relations Certification Authority",
    ],
  ])("rejects %s that passes codesign --verify", async (_label, details) => {
    const failures = await verifyBuiltDesktopSignature({
      list: async () => ["/release/mac-arm64/vbb.app"],
      platform: "darwin",
      productName: "vbb",
      releaseDir: "/release",
      run: (_command, args) => ({
        output: args[0] === "-dv" ? details : "",
        status: 0,
      }),
    });

    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(
      "/release/mac-arm64/vbb.app: the signature does not chain to a Developer ID Application certificate",
    );
    expect(failures[0]).toContain(details);
  });

  it("reports an app that codesign rejects", async () => {
    const failures = await verifyBuiltDesktopSignature({
      list: async () => ["/release/mac-arm64/vbb.app"],
      platform: "darwin",
      productName: "vbb",
      releaseDir: "/release",
      run: () => ({ output: "code object is not signed at all", status: 1 }),
    });

    expect(failures).toEqual([
      "/release/mac-arm64/vbb.app: code object is not signed at all",
    ]);
  });

  it("verifies Windows files with signtool", async () => {
    const calls: string[][] = [];

    const failures = await verifyBuiltDesktopSignature({
      list: async () => ["C:\\release\\vbb.exe"],
      platform: "win32",
      productName: "vbb",
      releaseDir: "C:\\release",
      run: (command, args) => {
        calls.push([command, ...args]);
        return { output: "", status: 0 };
      },
    });

    expect(failures).toEqual([]);
    expect(calls).toEqual([["signtool", "verify", "/pa", "C:\\release\\vbb.exe"]]);
  });

  it("fails when no artifact was built", async () => {
    const failures = await verifyBuiltDesktopSignature({
      list: async () => [],
      platform: "darwin",
      productName: "vbb",
      releaseDir: "/release",
      run: () => ({ output: "", status: 0 }),
    });

    expect(failures).toEqual(["No built vbb artifact found under /release."]);
  });
});

describe("listSignedArtifacts", () => {
  it("lists the macOS app bundles and the Windows executables", async () => {
    const releaseDir = await mkdtemp(join(tmpdir(), "vbb-signing-"));
    directories.push(releaseDir);
    await mkdir(join(releaseDir, "mac-arm64"));
    await mkdir(join(releaseDir, "linux-unpacked"));
    await writeFile(join(releaseDir, "vbb-1.0.0-x64.exe"), "");
    await writeFile(join(releaseDir, "notes.txt"), "");

    await expect(
      listSignedArtifacts({ platform: "darwin", productName: "vbb", releaseDir }),
    ).resolves.toEqual([join(releaseDir, "mac-arm64", "vbb.app")]);
    await expect(
      listSignedArtifacts({ platform: "win32", productName: "vbb", releaseDir }),
    ).resolves.toEqual([
      join(releaseDir, "win-unpacked", "vbb.exe"),
      join(releaseDir, "vbb-1.0.0-x64.exe"),
    ]);
  });
});

describe("verifySignedDesktopBuild", () => {
  const failingRun = () => ({ output: "invalid signature", status: 1 });

  it("fails a build that baked the flag but does not verify", async () => {
    const releaseDir = await mkdtemp(join(tmpdir(), "vbb-signing-"));
    directories.push(releaseDir);
    await mkdir(join(releaseDir, "mac-arm64"));

    const problem = await verifySignedDesktopBuild({
      electronBuilderArgs: ["--mac", "--arm64"],
      env: MAC_ENV,
      productName: "vbb",
      releaseDir,
      run: failingRun,
    });

    expect(problem).toContain("BB_DESKTOP_SIGNED was baked");
    expect(problem).toContain("invalid signature");
  });

  it("checks nothing for keychain mode, Linux, or a local build", async () => {
    const run = () => {
      throw new Error("must not run");
    };

    await expect(
      verifySignedDesktopBuild({
        electronBuilderArgs: ["--mac"],
        env: {},
        productName: "vbb",
        releaseDir: "/none",
        run,
      }),
    ).resolves.toBeNull();
    await expect(
      verifySignedDesktopBuild({
        electronBuilderArgs: ["--linux"],
        env: MAC_ENV,
        productName: "vbb",
        releaseDir: "/none",
        run,
      }),
    ).resolves.toBeNull();
    await expect(
      verifySignedDesktopBuild({
        electronBuilderArgs: ["--mac"],
        env: { ...MAC_ENV, BB_DESKTOP_LOCAL_BUILD: "1" },
        productName: "vbb",
        releaseDir: "/none",
        run,
      }),
    ).resolves.toBeNull();
  });
});
