import { ensurePersonalProject } from "@bb/db";
import { describe, expect, it } from "vitest";
import { storeAttachment } from "../../../src/services/projects/attachments.js";
import { validateMcpContextAttachments } from "../../../src/services/mcp/context-attachments.js";
import {
  withTestHarness,
  type TestAppHarness,
} from "../../helpers/test-app.js";

async function upload(
  harness: TestAppHarness,
  projectId: string,
  value: string,
) {
  return storeAttachment(
    harness.db,
    harness.config.dataDir,
    projectId,
    new File([value], "context.json", { type: "application/json" }),
  );
}

describe("MCP context attachments", () => {
  it("rejects malformed marked snapshots", async () => {
    await withTestHarness(async (harness) => {
      const project = ensurePersonalProject(harness.db);
      const attachment = await upload(harness, project.id, "not json");
      await expect(
        validateMcpContextAttachments({
          dataDir: harness.config.dataDir,
          input: [
            {
              experimental_mcpContext: true,
              path: attachment.path,
              type: "localFile",
            },
          ],
          projectId: project.id,
        }),
      ).rejects.toMatchObject({ body: { code: "mcp_context_invalid" } });
    });
  });

  it("does not inspect unmarked lookalikes", async () => {
    await withTestHarness(async (harness) => {
      const project = ensurePersonalProject(harness.db);
      const attachment = await upload(harness, project.id, "not json");
      await expect(
        validateMcpContextAttachments({
          dataDir: harness.config.dataDir,
          input: [{ path: attachment.path, type: "localFile" }],
          projectId: project.id,
        }),
      ).resolves.toBeUndefined();
    });
  });

  it("accepts a valid immutable context snapshot", async () => {
    await withTestHarness(async (harness) => {
      const project = ensurePersonalProject(harness.db);
      const value = JSON.stringify({
        kind: "resource",
        origin: {
          configSnapshotId: "snapshot",
          hostId: "host",
          serverName: "server",
        },
        requestedUri: "test://resource",
        result: {
          contents: [
            { mimeType: "text/plain", text: "value", uri: "test://resource" },
          ],
        },
        version: 1,
      });
      const attachment = await upload(harness, project.id, value);
      await expect(
        validateMcpContextAttachments({
          dataDir: harness.config.dataDir,
          input: [
            {
              experimental_mcpContext: true,
              path: attachment.path,
              type: "localFile",
            },
          ],
          projectId: project.id,
        }),
      ).resolves.toBeUndefined();
    });
  });

  it("rejects marked snapshots outside the current project", async () => {
    await withTestHarness(async (harness) => {
      const project = ensurePersonalProject(harness.db);
      const attachment = await upload(harness, project.id, "{}");
      await expect(
        validateMcpContextAttachments({
          dataDir: harness.config.dataDir,
          input: [
            {
              experimental_mcpContext: true,
              path: attachment.path,
              type: "localFile",
            },
          ],
          projectId: "wrong-project",
        }),
      ).rejects.toMatchObject({ body: { code: "mcp_context_invalid" } });
    });
  });
});
