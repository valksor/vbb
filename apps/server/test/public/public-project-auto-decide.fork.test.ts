import {
  CALLER_THREAD_HEADER_NAME,
  CLI_REQUEST_HEADER_NAME,
} from "@bb/config/app-surface";
import { ensurePersonalProject, getProject } from "@bb/db";
import { PERSONAL_PROJECT_ID } from "@bb/domain";
import {
  projectResponseSchema,
  sidebarBootstrapResponseSchema,
} from "@bb/server-contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readJson } from "../helpers/json.js";
import { seedHostSession, seedProjectWithSource } from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const AGENT_HEADERS = {
  [CLI_REQUEST_HEADER_NAME]: "1",
  [CALLER_THREAD_HEADER_NAME]: "thr_agent",
};

async function readProject(response: Response) {
  return projectResponseSchema.parse(await readJson(response));
}

function patchProject(
  harness: TestAppHarness,
  projectId: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return harness.app.request(`/api/v1/projects/${projectId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function seedStandardProject(harness: TestAppHarness) {
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    name: "Decide",
    path: "/tmp/project-auto-decide",
  });
  return project;
}

describe("project autoDecide", () => {
  it("defaults to on and is returned by list, show, update and the sidebar bootstrap", async () => {
    await withTestHarness(async (harness) => {
      const project = seedStandardProject(harness);
      ensurePersonalProject(harness.db);

      const shown = await harness.app.request(`/api/v1/projects/${project.id}`);
      expect(await readProject(shown)).toMatchObject({
        autoDecide: true,
      });

      const updated = await patchProject(harness, project.id, {
        autoDecide: false,
      });
      expect(updated.status).toBe(200);
      expect(await readProject(updated)).toMatchObject({
        id: project.id,
        name: "Decide",
        autoDecide: false,
      });

      const listed = await harness.app.request(
        "/api/v1/projects?includePersonal=true",
      );
      const projects = z
        .array(projectResponseSchema)
        .parse(await readJson(listed));
      expect(
        projects.map((entry) => [entry.id, entry.autoDecide]).sort(),
      ).toEqual(
        [
          [PERSONAL_PROJECT_ID, true],
          [project.id, false],
        ].sort(),
      );

      const shownAfter = await harness.app.request(
        `/api/v1/projects/${project.id}`,
      );
      expect(await readProject(shownAfter)).toMatchObject({
        autoDecide: false,
      });

      const bootstrap = sidebarBootstrapResponseSchema.parse(
        await readJson(await harness.app.request("/api/v1/sidebar-bootstrap")),
      );
      expect(bootstrap.projects.map((entry) => entry.autoDecide)).toEqual([
        false,
      ]);
      expect(bootstrap.personalProject.autoDecide).toBe(true);

      const restored = await patchProject(harness, project.id, {
        autoDecide: true,
      });
      expect(restored.status).toBe(200);
      expect(getProject(harness.db, project.id)?.autoDecide).toBe(true);
    });
  });

  it("rejects an empty update and a non-boolean autoDecide", async () => {
    await withTestHarness(async (harness) => {
      const project = seedStandardProject(harness);

      expect((await patchProject(harness, project.id, {})).status).toBe(400);
      expect(
        (await patchProject(harness, project.id, { autoDecide: "off" })).status,
      ).toBe(400);
      expect(getProject(harness.db, project.id)?.autoDecide).toBe(true);
    });
  });

  it("lets the personal project change autoDecide but never its name", async () => {
    await withTestHarness(async (harness) => {
      ensurePersonalProject(harness.db);

      const toggled = await patchProject(harness, PERSONAL_PROJECT_ID, {
        autoDecide: false,
      });
      expect(toggled.status).toBe(200);
      expect(await readProject(toggled)).toMatchObject({
        id: PERSONAL_PROJECT_ID,
        kind: "personal",
        autoDecide: false,
      });
      const before = getProject(harness.db, PERSONAL_PROJECT_ID);

      const renamed = await patchProject(harness, PERSONAL_PROJECT_ID, {
        name: "Renamed",
      });
      expect(renamed.status).toBe(404);

      const both = await patchProject(harness, PERSONAL_PROJECT_ID, {
        name: "Renamed",
        autoDecide: true,
      });
      expect(both.status).toBe(404);
      expect(getProject(harness.db, PERSONAL_PROJECT_ID)).toEqual(before);
      expect(before).toMatchObject({ autoDecide: false });
    });
  });

  it("refuses autoDecide from an agent thread and still lets the thread rename", async () => {
    await withTestHarness(async (harness) => {
      const project = seedStandardProject(harness);
      ensurePersonalProject(harness.db);
      const before = getProject(harness.db, project.id);

      const refused = await patchProject(
        harness,
        project.id,
        { autoDecide: false },
        AGENT_HEADERS,
      );
      expect(refused.status).toBe(403);
      expect(await readJson(refused)).toMatchObject({
        code: "project_auto_decide_user_only",
        message: "Only the user can change auto-decide. Use Settings → Projects.",
      });
      expect(getProject(harness.db, project.id)).toEqual(before);

      const refusedWithName = await patchProject(
        harness,
        project.id,
        { name: "Sneaky", autoDecide: false },
        AGENT_HEADERS,
      );
      expect(refusedWithName.status).toBe(403);
      expect(getProject(harness.db, project.id)).toEqual(before);

      const refusedPersonal = await patchProject(
        harness,
        PERSONAL_PROJECT_ID,
        { autoDecide: false },
        AGENT_HEADERS,
      );
      expect(refusedPersonal.status).toBe(403);
      expect(getProject(harness.db, PERSONAL_PROJECT_ID)?.autoDecide).toBe(true);

      const renamed = await patchProject(
        harness,
        project.id,
        { name: "Agent renamed" },
        AGENT_HEADERS,
      );
      expect(renamed.status).toBe(200);
      expect(await readProject(renamed)).toMatchObject({
        name: "Agent renamed",
        autoDecide: true,
      });

      const cliWithoutThread = await patchProject(
        harness,
        project.id,
        { autoDecide: false },
        { [CLI_REQUEST_HEADER_NAME]: "1" },
      );
      expect(cliWithoutThread.status).toBe(200);
      expect(getProject(harness.db, project.id)?.autoDecide).toBe(false);
    });
  });
});
