import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/server.js";

export const TOKEN = "test-token-0123456789-abcdefghijkl";

/** Starts an HTTP server on a free port. handler(req, res, body) */
export async function serve(handler) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString("utf8");
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    try { await handler(req, res, body); } catch (e) { res.writeHead(500); res.end(String(e)); }
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, seen, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) };
}

export function json(res, status, obj, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(obj));
}

/** Starts the connector with the given environment. Returns { url, logs, close, cfg }. */
export async function startConnector(env) {
  const { cfg, errors } = loadConfig({ CONNECTOR_TOKEN: TOKEN, ALLOW_HTTP: "true", ...env });
  if (errors.length) throw new Error(errors.join("\n"));
  const logs = [];
  const { server } = createApp({ cfg, log: (level, msg, fields) => logs.push({ level, msg, ...fields }) });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, logs, cfg, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) };
}

/** An MCP client connected to the connector at `url`. */
export async function mcpClient(url, token = TOKEN) {
  const transport = new StreamableHTTPClientTransport(new URL(url + "/mcp"), { requestInit: { headers: token ? { Authorization: `Bearer ${token}` } : {} } });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

export const payload = r => r.structuredContent ?? JSON.parse(r.content[0].text);
export const text = r => r.content.map(c => c.text).join("\n");
