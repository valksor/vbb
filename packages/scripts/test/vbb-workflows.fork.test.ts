import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflowsDir = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  ".github",
  "workflows",
);

interface WorkflowJob {
  if?: string | boolean;
  needs?: string | string[];
  permissions?: Record<string, string>;
  "runs-on"?: string;
  steps?: Array<{ name?: string; if?: string; run?: string; uses?: string }>;
}

interface Workflow {
  on: Record<string, unknown>;
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
}

function readText(file: string): string {
  return readFileSync(resolve(workflowsDir, file), "utf8");
}

function readWorkflow(file: string): Workflow {
  return parse(readText(file)) as Workflow;
}

function job(file: string, name: string): WorkflowJob {
  const found = readWorkflow(file).jobs[name];
  if (found === undefined) throw new Error(`${file} has no job ${name}`);
  return found;
}

function stepIndex(found: WorkflowJob, name: string): number {
  return (found.steps ?? []).findIndex((step) => step.name === name);
}

describe("get-bb/bb-only workflows", () => {
  const gated: Array<[string, string]> = [
    ["deploy-ai-gateway.yml", "deploy"],
    ["deploy-connect-next.yml", "deploy"],
    ["deploy-connect.yml", "deploy"],
    ["deploy-demo-server.yml", "deploy"],
    ["deploy-web.yml", "deploy"],
    ["marketplace-v2-live.yml", "validate"],
    ["mobile-android-eas.yml", "build"],
    ["mobile-ios-eas.yml", "build"],
  ];

  it.each(gated)("%s runs only on get-bb/bb", (file, name) => {
    const condition = String(job(file, name).if);
    expect(condition).toContain("github.repository == 'get-bb/bb'");
    expect(condition).not.toContain("valksor/vbb");
  });

  it("the publish workflow skips the mobile builds off get-bb/bb", () => {
    for (const name of ["nightly-mobile-android", "nightly-mobile-ios"]) {
      expect(String(job("publish-bb-app.yml", name).if)).toContain(
        "github.repository == 'get-bb/bb'",
      );
    }
  });
});

describe("runners on valksor/vbb", () => {
  it.each(["build-desktop.yml", "ci.yml", "version-lockstep.yml"])(
    "%s keeps blacksmith runners for other repositories only",
    (file) => {
      const lines = readText(file)
        .split("\n")
        .filter((line) => line.includes("blacksmith-"));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line).toContain("github.repository == 'valksor/vbb' &&");
      }
    },
  );

  it("builds the desktop on GitHub-hosted runners with the pinned Linux image", () => {
    const text = readText("build-desktop.yml");
    expect(text).toContain("'macos-15'");
    expect(text).toContain("'ubuntu-22.04'");
    expect(text).toContain("'windows-latest'");
  });
});

describe("ci.yml on valksor/vbb", () => {
  it("runs on pushes to master and still on main", () => {
    const push = readWorkflow("ci.yml").on.push as { branches: string[] };
    expect(push.branches).toEqual(expect.arrayContaining(["main", "master"]));
  });

  it("runs the lettland gate read-only on pull requests and pushes", () => {
    const workflow = readWorkflow("ci.yml");
    const gate = workflow.jobs["lettland-seed"];
    expect(Object.keys(workflow.on)).toEqual(
      expect.arrayContaining(["push", "pull_request"]),
    );
    expect(String(gate?.if)).toBe("${{ github.repository == 'valksor/vbb' }}");
    expect(gate?.permissions).toEqual({ contents: "read" });
    expect(
      gate?.steps?.some(
        (step) => step.run === "node scripts/check-lettland-seed.fork.mjs",
      ),
    ).toBe(true);
  });

  it("runs the root fork script tests through turbo", () => {
    const tests = job("ci.yml", "fork-scripts");
    expect(tests.permissions).toEqual({ contents: "read" });
    expect(tests.needs).toBeUndefined();
    expect(
      tests.steps?.some(
        (step) => step.run?.startsWith("pnpm exec turbo run //#test:fork-pure") === true,
      ),
    ).toBe(true);
    const install = stepIndex(tests, "Install dependencies");
    const run = stepIndex(tests, "Run the fork script tests");
    expect(install).toBeGreaterThanOrEqual(0);
    expect(run).toBeGreaterThan(install);
  });

  it("limits the root fork test task to the fork script tests, which do not import vitest", () => {
    const rootPackage = JSON.parse(
      readFileSync(resolve(workflowsDir, "..", "..", "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    expect(rootPackage.scripts["test:fork-pure"]).toBe(
      'node --test "scripts/*.fork.test.mjs"',
    );
    const scriptsDir = resolve(workflowsDir, "..", "..", "scripts");
    for (const file of readdirSync(scriptsDir).filter((name) =>
      /\.fork\.test\.mjs$/u.test(name),
    )) {
      expect(
        readFileSync(resolve(scriptsDir, file), "utf8"),
        file,
      ).not.toMatch(/from ["']vitest["']/u);
    }
  });

  it("lists every fork script and test file as an input of the root fork test task", () => {
    const turbo = JSON.parse(
      readFileSync(
        resolve(workflowsDir, "..", "..", "turbo.json"),
        "utf8",
      ).replace(/^\s*\/\/.*$/gmu, ""),
    ) as { tasks: Record<string, { inputs?: string[] }> };
    const inputs = turbo.tasks["//#test:fork-pure"]?.inputs ?? [];
    const scriptsDir = resolve(workflowsDir, "..", "..", "scripts");
    const files = readdirSync(scriptsDir).filter((name) =>
      /\.fork\.(?:test\.)?mjs$/u.test(name),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(inputs, file).toContain(`$TURBO_ROOT$/scripts/${file}`);
    }
  });

  it("never uses pull_request_target and never grants the OIDC token to the gate", () => {
    for (const file of ["ci.yml", "publish-bb-app.yml"]) {
      expect(Object.keys(readWorkflow(file).on)).not.toContain(
        "pull_request_target",
      );
    }
    expect(readText("ci.yml")).not.toContain("id-token");
    expect(readText("publish-bb-app.yml")).not.toContain("lettland");
  });
});

describe("publish-bb-app.yml on valksor/vbb", () => {
  const workflow = readWorkflow("publish-bb-app.yml");

  it("publishes @valksor/vbb from master and bb-app from main", () => {
    expect(workflow.env?.NPM_PACKAGE_NAME).toBe(
      "${{ github.repository == 'valksor/vbb' && '@valksor/vbb' || 'bb-app' }}",
    );
    expect(workflow.env?.RELEASE_BRANCH).toBe(
      "${{ github.repository == 'valksor/vbb' && 'master' || 'main' }}",
    );
    for (const name of ["publish", "publish-plugin-sdk"]) {
      const guard = job("publish-bb-app.yml", name).steps?.find(
        (step) => step.name === "Require main branch",
      );
      expect(guard?.if).toBe(
        "${{ github.ref != format('refs/heads/{0}', env.RELEASE_BRANCH) }}",
      );
    }
  });

  it("runs the cron on get-bb/bb and valksor/vbb only", () => {
    const condition = String(job("publish-bb-app.yml", "publish").if);
    expect(condition).toContain("github.repository == 'get-bb/bb'");
    expect(condition).toContain("github.repository == 'valksor/vbb'");
  });

  it("skips the plugin SDK job on valksor/vbb", () => {
    const condition = String(
      job("publish-bb-app.yml", "publish-plugin-sdk").if,
    );
    expect(condition).toContain("github.repository != 'valksor/vbb'");
    expect(condition).toContain("github.repository == 'get-bb/bb'");
  });

  it.each(["publish", "publish-nightly"])(
    "%s prepares the vbb package before it previews and publishes",
    (name) => {
      const found = job("publish-bb-app.yml", name);
      const prepare = stepIndex(found, "Prepare the vbb package");
      expect(prepare).toBeGreaterThan(-1);
      expect(found.steps?.[prepare]?.if).toBe(
        "${{ github.repository == 'valksor/vbb' }}",
      );
      expect(found.steps?.[prepare]?.run).toBe(
        "node scripts/prepare-vbb-publish.fork.mjs",
      );
      expect(prepare).toBeLessThan(stepIndex(found, "Preview npm package"));
      expect(prepare).toBeGreaterThan(stepIndex(found, "Smoke bb-app tarball"));
    },
  );

  it("gives only the npm publish jobs the OIDC token", () => {
    const withToken = Object.entries(workflow.jobs)
      .filter(([, found]) => found.permissions?.["id-token"] === "write")
      .map(([name]) => name)
      .sort();
    expect(withToken).toEqual([
      "publish",
      "publish-nightly",
      "publish-plugin-sdk",
    ]);
  });
});
