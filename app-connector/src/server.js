// App Connector: an MCP server (Streamable HTTP, stateless) for Claude custom connectors.
//   GET  /         -> plain text "running" page
//   GET  /healthz  -> {"status":"ok"} for health checks
//   POST /mcp      -> MCP endpoint (needs the connector token)
import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig } from "./config.js";
import { catalogSource } from "./catalog.js";
import { createMcpServer } from "./mcp.js";
import { VERSION } from "./http.js";

export function makeLogger(level = "info", out = process.stdout) {
  return (lvl, msg, fields = {}) => {
    if (lvl === "debug" && level !== "debug") return;
    out.write(JSON.stringify({ time: new Date().toISOString(), level: lvl, msg, ...fields }) + "\n");
  };
}

function tokenChecker(tokens) {
  const digests = tokens.map(t => createHash("sha256").update(t).digest());
  return presented => {
    if (!presented) return false;
    const d = createHash("sha256").update(presented).digest();
    let ok = false;
    for (const x of digests) ok = timingSafeEqual(x, d) || ok; // compare with every token, in constant time
    return ok;
  };
}

function rateLimiter(perMinute) {
  let tokens = perMinute, last = Date.now();
  return () => {
    const now = Date.now();
    tokens = Math.min(perMinute, tokens + ((now - last) * perMinute) / 60_000);
    last = now;
    if (tokens < 1) return Math.max(1, Math.ceil(((1 - tokens) * 60) / perMinute));
    tokens -= 1;
    return 0;
  };
}

const BASE_HEADERS = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" };

function send(res, status, type, body, headers = {}) {
  res.writeHead(status, { "content-type": type, ...headers });
  res.end(body);
}
function rpcError(res, status, code, message, headers = {}) {
  send(res, status, "application/json", JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), headers);
}
const clientIp = req => String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || "";

export function createApp({ cfg, log = makeLogger(cfg.logLevel), fetchImpl = fetch, source }) {
  source ??= catalogSource(cfg, { fetchImpl });
  const checkToken = cfg.tokens.length ? tokenChecker(cfg.tokens) : null;
  if (!checkToken && !cfg.allowNoAuth) throw new Error("A connector token is required.");
  const take = rateLimiter(cfg.rateLimit);
  const ctx = { cfg, source, log, fetchImpl };

  const server = http.createServer(async (req, res) => {
    for (const [k, v] of Object.entries(BASE_HEADERS)) res.setHeader(k, v);
    let path = "/";
    try { path = new URL(req.url || "/", "http://localhost").pathname; } catch { /* keep "/" */ }
    try {
      if (path === "/" || path === "/healthz") {
        if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "text/plain", "Method not allowed\n", { allow: "GET, HEAD" });
        return path === "/healthz"
          ? send(res, 200, "application/json", '{"status":"ok"}')
          : send(res, 200, "text/plain; charset=utf-8", "App Connector is running. Claude connects at /mcp.\n");
      }
      if (path !== "/mcp") return send(res, 404, "text/plain", "Not found\n");

      if (checkToken) {
        const m = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization || ""));
        const presented = m ? m[1] : String(req.headers["x-connector-token"] || "").trim();
        if (!checkToken(presented)) {
          log("warn", "rejected a request without a valid token", { ip: clientIp(req) });
          return rpcError(res, 401, -32001, "Unauthorized: send the connector token as a Bearer token.", { "www-authenticate": 'Bearer realm="app-connector"' });
        }
      }
      const wait = take();
      if (wait) return rpcError(res, 429, -32002, "Too many requests. Try again shortly.", { "retry-after": String(wait) });
      if (req.method !== "POST") return rpcError(res, 405, -32000, "Method not allowed: this connector only answers POST requests.", { allow: "POST" });

      if (!source.peek()) await Promise.race([source.get().catch(() => null), new Promise(r => setTimeout(r, 5000).unref())]);
      const mcp = createMcpServer(ctx);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: 1_048_576 });
      res.on("close", () => { transport.close().catch(() => {}); mcp.close().catch(() => {}); });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      log("error", "request failed", { error: String(e?.message || e).slice(0, 300) });
      if (!res.headersSent) rpcError(res, 500, -32603, "Internal error");
      else res.end();
    }
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 65_000;
  return { server, source };
}

async function main() {
  const { cfg, errors } = loadConfig();
  const log = makeLogger(cfg.logLevel);
  if (errors.length) {
    for (const problem of errors) log("error", "configuration problem", { problem });
    process.exit(1);
  }
  const { server, source } = createApp({ cfg, log });
  if (cfg.mode === "openapi") {
    source.get().then(
      c => log("info", "loaded actions from OpenAPI", { actions: c.actions.length, skipped: c.warnings.length }),
      e => log("error", "couldn't load the OpenAPI document; will retry on the next request", { problem: (e.problems || [e.message]).join(" ") })
    );
  } else {
    try { await source.get(); }
    catch (e) {
      for (const problem of e.problems || [e.message]) log("error", "configuration problem", { problem });
      process.exit(1);
    }
  }
  server.listen(cfg.port, () => {
    const c = source.peek();
    log("info", "App Connector started", {
      version: VERSION, port: cfg.port, mode: cfg.mode, app: c?.app.name || cfg.appName || "(loading)",
      actions: c ? c.actions.length : "loading", writes: cfg.allowWrites ? "on" : "off",
      auth: cfg.tokens.length ? "token" : "OFF (local testing only)"
    });
  });
  const stop = signal => {
    log("info", "stopping", { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
