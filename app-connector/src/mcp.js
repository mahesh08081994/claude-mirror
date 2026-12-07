// Builds one MCP server for one HTTP request (stateless mode: nothing is kept
// between requests, so the container can scale to zero at any time).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { VERSION } from "./http.js";
import { instructions, runTool, toolList } from "./tools.js";

export function createMcpServer(ctx) {
  const server = new Server(
    { name: "app-connector", title: "App Connector", version: VERSION },
    { capabilities: { tools: { listChanged: false } }, instructions: instructions(ctx.cfg, ctx.source.peek()) }
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const catalog = await ctx.source.get().catch(() => null);
    return { tools: toolList({ cfg: ctx.cfg, catalog }) };
  });
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) =>
    runTool(req.params.name, req.params.arguments, { ...ctx, signal: extra?.signal }));
  return server;
}
