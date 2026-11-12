import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "bb-mcp-fixture", version: "1" },
  { capabilities: { prompts: {}, resources: {}, tools: {} } },
);
if (process.env.PID_PATH)
  await writeFile(process.env.PID_PATH, String(process.pid));
if (process.env.HOLD_STARTUP === "true")
  await new Promise<void>(() => setInterval(() => undefined, 1_000));
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [{ inputSchema: { type: "object" }, name: "fixture-tool" }],
}));
server.setRequestHandler(CallToolRequestSchema, () => ({
  content: [{ text: "fixture-result", type: "text" }],
}));
server.setRequestHandler(ListResourcesRequestSchema, () => ({
  resources: [{ name: "fixture-resource", uri: "fixture://resource" }],
}));
server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({
  resourceTemplates: [],
}));
server.setRequestHandler(ListPromptsRequestSchema, () => ({
  prompts: [{ name: "fixture-prompt" }],
}));
await server.connect(new StdioServerTransport());
import { writeFile } from "node:fs/promises";
