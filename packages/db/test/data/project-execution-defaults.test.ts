import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { noopNotifier } from "../../src/notifier.js";
import { deleteProject, createProject } from "../../src/data/projects.js";
import {
  getProjectExecutionDefaults,
  setProjectDefaultPermissionMode,
  upsertProjectExecutionDefaults,
} from "../../src/data/project-execution-defaults.js";
import { upsertHost } from "../../src/data/hosts.js";
import { projectExecutionDefaults } from "../../src/schema.js";
import { createMigratedConnection } from "../../src/testing.js";

function setup() {
  const db = createMigratedConnection();
  const host = upsertHost(db, noopNotifier, {
    name: "defaults-host",
  });
  const { project } = createProject(db, noopNotifier, {
    name: "defaults-project",
    source: {
      type: "local_path",
      hostId: host.id,
      path: "/tmp/defaults-project",
    },
  });
  return { db, project };
}

describe("project-execution-defaults", () => {
  it("returns null when a project has no stored defaults for a provider", () => {
    const { db, project } = setup();

    expect(
      getProjectExecutionDefaults(db, {
        projectId: project.id,
      }),
    ).toBeNull();
  });

  it("upserts provider-scoped execution defaults", () => {
    const { db, project } = setup();

    upsertProjectExecutionDefaults(db, {
      projectId: project.id,
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "medium",
      permissionMode: "full",
      serviceTier: "default",
    });

    expect(
      getProjectExecutionDefaults(db, {
        projectId: project.id,
      }),
    ).toEqual({
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "medium",
      permissionMode: "full",
      serviceTier: "default",
    });
  });

  it("replaces the previous defaults for the same project and provider", () => {
    const { db, project } = setup();

    upsertProjectExecutionDefaults(db, {
      projectId: project.id,
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "medium",
      permissionMode: "full",
      serviceTier: "default",
    });
    upsertProjectExecutionDefaults(db, {
      projectId: project.id,
      providerId: "codex",
      model: "gpt-5-mini",
      reasoningLevel: "high",
      permissionMode: "accept-edits",
      serviceTier: "fast",
    });

    expect(
      getProjectExecutionDefaults(db, {
        projectId: project.id,
      }),
    ).toEqual({
      providerId: "codex",
      model: "gpt-5-mini",
      reasoningLevel: "high",
      permissionMode: "accept-edits",
      serviceTier: "fast",
    });
  });

  it("replaces the remembered provider choice for the project", () => {
    const { db, project } = setup();

    upsertProjectExecutionDefaults(db, {
      projectId: project.id,
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "medium",
      permissionMode: "full",
      serviceTier: "default",
    });
    upsertProjectExecutionDefaults(db, {
      projectId: project.id,
      providerId: "claude-code",
      model: "claude-opus-4-1",
      reasoningLevel: "high",
      permissionMode: "auto",
      serviceTier: "fast",
    });

    expect(
      getProjectExecutionDefaults(db, {
        projectId: project.id,
      }),
    ).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-4-1",
    });
  });

  it("deletes defaults when the project is deleted", () => {
    const { db, project } = setup();

    upsertProjectExecutionDefaults(db, {
      projectId: project.id,
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "medium",
      permissionMode: "full",
      serviceTier: "default",
    });

    expect(deleteProject(db, noopNotifier, project.id)).toBe(true);
    expect(
      getProjectExecutionDefaults(db, {
        projectId: project.id,
      }),
    ).toBeNull();
  });

  it("changes only the permission mode and updated_at of an existing row", () => {
    const { db, project } = setup();
    upsertProjectExecutionDefaults(db, {
      projectId: project.id,
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "high",
      permissionMode: "auto",
      serviceTier: "fast",
    });
    db.update(projectExecutionDefaults)
      .set({ updatedAt: 1 })
      .where(eq(projectExecutionDefaults.projectId, project.id))
      .run();

    const changed = setProjectDefaultPermissionMode(db, {
      projectId: project.id,
      permissionMode: "full",
      execution: {
        providerId: "claude-code",
        model: "other-model",
        reasoningLevel: "low",
        serviceTier: "default",
      },
    });

    const after = db
      .select()
      .from(projectExecutionDefaults)
      .where(eq(projectExecutionDefaults.projectId, project.id))
      .get();
    expect(changed).toBe(true);
    expect(after).toMatchObject({
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "high",
      serviceTier: "fast",
      permissionMode: "full",
    });
    expect(after?.updatedAt).toBeGreaterThan(1);
  });

  it("does not write when the mode already matches", () => {
    const { db, project } = setup();
    upsertProjectExecutionDefaults(db, {
      projectId: project.id,
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "high",
      permissionMode: "full",
      serviceTier: "fast",
    });
    db.update(projectExecutionDefaults)
      .set({ updatedAt: 1 })
      .where(eq(projectExecutionDefaults.projectId, project.id))
      .run();

    const changed = setProjectDefaultPermissionMode(db, {
      projectId: project.id,
      permissionMode: "full",
      execution: {
        providerId: "codex",
        model: "gpt-5",
        reasoningLevel: "high",
        serviceTier: "fast",
      },
    });

    expect(changed).toBe(false);
    expect(
      db
        .select()
        .from(projectExecutionDefaults)
        .where(eq(projectExecutionDefaults.projectId, project.id))
        .get()?.updatedAt,
    ).toBe(1);
  });

  it("inserts a full row from the thread's execution when there is none", () => {
    const { db, project } = setup();

    const changed = setProjectDefaultPermissionMode(db, {
      projectId: project.id,
      permissionMode: "full",
      execution: {
        providerId: "claude-code",
        model: "claude-opus",
        reasoningLevel: "low",
        serviceTier: "default",
      },
    });

    expect(changed).toBe(true);
    expect(getProjectExecutionDefaults(db, { projectId: project.id })).toEqual({
      providerId: "claude-code",
      model: "claude-opus",
      reasoningLevel: "low",
      permissionMode: "full",
      serviceTier: "default",
    });
  });
});
