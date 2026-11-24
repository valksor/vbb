import { registerTerminalHandoffRoutes } from "./terminal-handoffs.fork.js";
import type { Hono } from "hono";
import { registerBranchPromotionRoutes } from "./branch-promotion.fork.js";
import type { AppDeps } from "../../types.js";
import type { ResolvePluginRpcCaller } from "../../request-context.js";
import { registerThreadActionRoutes } from "./actions.js";
import { registerThreadBaseRoutes } from "./base.js";
import { registerThreadDataRoutes } from "./data.js";
import { registerThreadTransferRoutes } from "./transfer.js";
import { registerThreadInteractionRoutes } from "./interactions.js";
import { registerThreadTabRoutes } from "./tabs.js";
import { registerThreadMcpRoutes } from "./mcp.js";

export function registerThreadRoutes(
  app: Hono,
  deps: AppDeps,
  plugins: { resolveRpcCaller: ResolvePluginRpcCaller },
): void {
  registerBranchPromotionRoutes(app, deps);
  registerThreadBaseRoutes(app, deps);
  registerThreadActionRoutes(app, deps, plugins);
  registerThreadDataRoutes(app, deps);
  registerThreadTransferRoutes(app, deps);
  registerThreadInteractionRoutes(app, deps);
  registerTerminalHandoffRoutes(app, deps, plugins);
  registerThreadMcpRoutes(app, deps);
  registerThreadTabRoutes(app, deps);
}
