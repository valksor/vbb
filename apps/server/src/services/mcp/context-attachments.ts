import { mcpContextSnapshotSchema, type PromptInput } from "@bb/domain";
import { readAttachment } from "../projects/attachments.js";
import { ApiError } from "../../errors.js";

function invalidMcpContextAttachment(): ApiError {
  return new ApiError(
    400,
    "mcp_context_invalid",
    "The MCP context attachment is invalid.",
  );
}

export async function validateMcpContextAttachments(args: {
  dataDir: string;
  input: readonly PromptInput[];
  projectId: string;
}): Promise<void> {
  for (const item of args.input) {
    if (item.type !== "localFile" || item.experimental_mcpContext !== true) {
      continue;
    }
    let parsed: unknown;
    try {
      const attachment = await readAttachment(
        args.dataDir,
        args.projectId,
        item.path,
      );
      parsed = JSON.parse(attachment.content.toString("utf8"));
    } catch {
      throw invalidMcpContextAttachment();
    }
    if (!mcpContextSnapshotSchema.safeParse(parsed).success) {
      throw invalidMcpContextAttachment();
    }
  }
}
