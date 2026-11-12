import type {
  HostDaemonOnlineRpcCommand,
  HostDaemonOnlineRpcResultForCommand,
} from "@bb/host-daemon-contract";
import { McpSessionManager } from "../mcp/session-manager.js";

type McpCommand = Extract<HostDaemonOnlineRpcCommand, { type: `mcp.${string}` }>;

export function handleMcpCommand<TCommand extends McpCommand>(
  manager: McpSessionManager,
  command: TCommand,
  signal: AbortSignal,
): Promise<HostDaemonOnlineRpcResultForCommand<TCommand>>;
export async function handleMcpCommand(
  manager: McpSessionManager,
  command: McpCommand,
  signal: AbortSignal,
): Promise<HostDaemonOnlineRpcResultForCommand<McpCommand>> {
  switch (command.type) {
    case "mcp.session.prepare":
      return manager.prepare(command, signal);
    case "mcp.session.recover":
      return manager.recover(command);
    case "mcp.session.dispose":
      return manager.dispose(command);
    case "mcp.tools.call":
      return manager.callTool(command, signal);
    case "mcp.resources.list":
      return manager.listResources(command, signal);
    case "mcp.resources.read":
      return manager.readResource(command, signal);
    case "mcp.prompts.list":
      return manager.listPrompts(command, signal);
    case "mcp.prompts.get":
      return manager.getPrompt(command, signal);
    case "mcp.authorization.start":
      return manager.authorizationStart(command, signal);
    case "mcp.authorization.finish":
      return manager.authorizationFinish(command, signal);
    case "mcp.authorization.cancel":
      return manager.authorizationCancel(command);
    case "mcp.authorization.disconnect":
      return manager.authorizationDisconnect(command);
  }
}
