import type { Thread } from "@bb/domain";

export function isArchiveRunningStatus(status: Thread["status"]): boolean {
  return status === "starting" || status === "active" || status === "stopping";
}
