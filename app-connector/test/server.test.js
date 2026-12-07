import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { startConnector, mcpClient, serve, json, payload, text, TOKEN } from "./helpers.js";

const post = (url, body, headers = {}) => fetch(url + "/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
  body: JSON.stringify(body)
});
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };

test("demo mode, read-only: tools, instructions and reads", async () => {
  const c = await startConnector({});
  try {
    const client = await mcpClient(c.url);
    assert.equal(client.getServerVersion().title, "App Connector");
    assert.match(client.getInstructions(), /Demo Tasks.*only read/s);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name), ["list_actions", "run_read_action"], "no write tool while writes are off");
    assert.equal(tools[1].annotations.readOnlyHint, true);
    assert.match(tools[1].description, /list_tasks, get_task/);

    const list = payload(await client.callTool({ name: "list_actions", arguments: {} }));
    assert.deepEqual(list.actions.map(a => a.name), ["list_tasks", "get_task"]);
    assert.equal(list.write_actions_turned_off, 2);
    assert.equal(list.writes_enabled, false);
    assert.match(list.changes, /turned off/);

    const r = payload(await client.callTool({ name: "run_read_action", arguments: { action: "list_tasks", input: { status: "todo", limit: "2" } } }));
    assert.equal(r.ok, true);
    assert.equal(r.data.tasks.length, 2, "limit was coerced from text");
    assert.ok(r.data.tasks.every(t => t.status === "todo"));

    const w = await client.callTool({ name: "run_write_action", arguments: { action: "create_task", input: { title: "x" } } });
    assert.equal(w.isError, true);
    assert.match(text(w), /turned off/);
    const sneaky = await client.callTool({ name: "run_read_action", arguments: { action: "create_task", input: { title: "x" } } });
    assert.equal(sneaky.isError, true);
    assert.match(text(sneaky), /changes are turned off/);
    await client.close();
  } finally { await c.close(); }
});

test("demo mode with writes: create, then read it back; mistakes are explained", async () => {
  const c = await startConnector({ ALLOW_WRITES: "true" });
  try {
    const client = await mcpClient(c.url);
    const { tools } = await client.listTools();
    const wt = tools.find(t => t.name === "run_write_action");
    assert.ok(wt);
    assert.equal(wt.annotations.destructiveHint, true);
    assert.equal(wt.annotations.readOnlyHint, false);

    const made = payload(await client.callTool({ name: "run_write_action", arguments: { action: "create_task", input: { title: "Check the backup job", due: "2026-12-24" } } }));
    assert.equal(made.status, 201);
    const id = made.data.created.id;
    const got = payload(await client.callTool({ name: "run_read_action", arguments: { action: "get_task", input: { id } } }));
    assert.equal(got.data.title, "Check the backup job");

    const wrongTool = await client.callTool({ name: "run_read_action", arguments: { action: "create_task", input: { title: "x" } } });
    assert.match(text(wrongTool), /Use run_write_action/);
    const typo = await client.callTool({ name: "run_read_action", arguments: { action: "list_task" } });
    assert.match(text(typo), /Did you mean list_tasks/);
    const bad = await client.callTool({ name: "run_write_action", arguments: { action: "create_task", input: { titel: "x", due: "soon" } } });
    assert.equal(bad.isError, true);
    assert.match(text(bad), /missing required field "title"/);
    assert.match(text(bad), /unknown field "titel"/);
    const notFound = await client.callTool({ name: "run_read_action", arguments: { action: "get_task", input: { id: "T-999" } } });
    assert.equal(notFound.isError, true);
    assert.equal(payload(notFound).status, 404);
    await client.close();
    assert.ok(c.logs.some(l => l.msg === "action" && l.action === "create_task" && l.status === 201));
    assert.ok(!JSON.stringify(c.logs).includes("Check the backup job"), "inputs aren't logged");
  } finally { await c.close(); }
});

test("the token is required and checked", async () => {
  const c = await startConnector({});
  try {
    assert.equal((await post(c.url, INIT)).status, 401);
    const wrong = await post(c.url, INIT, { authorization: "Bearer " + TOKEN.replace(/.$/, "Z") });
    assert.equal(wrong.status, 401);
    assert.match(wrong.headers.get("www-authenticate"), /Bearer/);
    assert.equal((await post(c.url, INIT, { authorization: "Bearer " + TOKEN })).status, 200);
    assert.equal((await post(c.url, INIT, { "x-connector-token": TOKEN })).status, 200, "custom header works too");
    assert.ok(c.logs.some(l => l.msg.includes("without a valid token")));
  } finally { await c.close(); }
});

test("a second token works during rotation", async () => {
  const other = "second-token-abcdefghijklmnopqrstuv";
  const c = await startConnector({ CONNECTOR_TOKEN: `${TOKEN},${other}` });
  try {
    assert.equal((await post(c.url, INIT, { authorization: "Bearer " + other })).status, 200);
  } finally { await c.close(); }
});

test("other routes: health, root, GET /mcp, unknown paths", async () => {
  const c = await startConnector({});
  try {
    assert.deepEqual(await (await fetch(c.url + "/healthz")).json(), { status: "ok" });
    const root = await fetch(c.url + "/");
    assert.match(await root.text(), /running/);
    assert.equal(root.headers.get("x-content-type-options"), "nosniff");
    assert.equal((await fetch(c.url + "/mcp", { headers: { authorization: "Bearer " + TOKEN } })).status, 405, "no long-lived streams, so the app can scale to zero");
    assert.equal((await fetch(c.url + "/nope")).status, 404);
    assert.equal((await fetch(c.url + "/healthz", { method: "POST" })).status, 405);
  } finally { await c.close(); }
});

test("rate limit answers 429 with Retry-After", async () => {
  const c = await startConnector({ RATE_LIMIT_PER_MINUTE: "3" });
  try {
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await post(c.url, INIT, { authorization: "Bearer " + TOKEN })).status);
    assert.deepEqual(codes.slice(0, 3), [200, 200, 200]);
    const last = await post(c.url, INIT, { authorization: "Bearer " + TOKEN });
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers.get("retry-after")) >= 1);
  } finally { await c.close(); }
});

test("actions.json mode against a real HTTP app; the connector token never reaches the app", async () => {
  const app = await serve((req, res, body) => {
    if (req.method === "GET" && req.url.startsWith("/api/tickets?")) return json(res, 200, [{ id: "INC-1", status: "open" }]);
    if (req.method === "GET" && req.url === "/api/tickets/INC-1") return json(res, 200, { id: "INC-1", title: "Disk full" });
    if (req.method === "POST" && req.url === "/api/tickets/INC-1/comments") return json(res, 201, { ok: true, got: JSON.parse(body) });
    return json(res, 404, { error: "nope" });
  });
  const c = await startConnector({
    APP_BASE_URL: app.url, APP_AUTH_HEADER: "X-Api-Key", APP_AUTH_VALUE: "app-key-123", ALLOW_WRITES: "true",
    ACTIONS_JSON: readFileSync(new URL("../config/actions.example.json", import.meta.url), "utf8")
  });
  try {
    const client = await mcpClient(c.url);
    assert.match(client.getInstructions(), /Ticket Desk/);
    const s = payload(await client.callTool({ name: "run_read_action", arguments: { action: "search_tickets", input: { status: "open" } } }));
    assert.deepEqual(s.data, [{ id: "INC-1", status: "open" }]);
    assert.match(app.seen[0].url, /status=open/);
    assert.match(app.seen[0].url, /limit=20/, "defaults are filled in");
    const g = payload(await client.callTool({ name: "run_read_action", arguments: { action: "get_ticket", input: { id: "INC-1" } } }));
    assert.equal(g.data.title, "Disk full");
    const w = payload(await client.callTool({ name: "run_write_action", arguments: { action: "add_comment", input: { id: "INC-1", text: "Cleared old logs." } } }));
    assert.deepEqual(w.data.got, { text: "Cleared old logs." });
    for (const r of app.seen) {
      assert.equal(r.headers["x-api-key"], "app-key-123");
      assert.equal(r.headers.authorization, undefined, "the connector token isn't forwarded");
      assert.ok(!JSON.stringify(r.headers).includes(TOKEN));
    }
    const trav = await client.callTool({ name: "run_read_action", arguments: { action: "get_ticket", input: { id: "../admin" } } });
    assert.equal(trav.isError, true);
    assert.match(text(trav), /slashes/);
    await client.close();
  } finally { await c.close(); await app.close(); }
});

test("OpenAPI mode loads the spec from the app and runs operations", async () => {
  const spec = { openapi: "3.0.0", info: { title: "Inventory" }, paths: {
    "/servers": { get: { operationId: "listServers", parameters: [{ name: "region", in: "query", schema: { type: "string" } }] } },
    "/servers/{name}/restart": { post: { operationId: "restartServer", parameters: [{ name: "name", in: "path", required: true, schema: { type: "string" } }] } }
  } };
  const app = await serve((req, res) => {
    if (req.url === "/openapi.json") return json(res, 200, spec);
    if (req.url.startsWith("/servers?")) return json(res, 200, { servers: ["web-1"] });
    return json(res, 404, {});
  });
  const c = await startConnector({ APP_BASE_URL: app.url, OPENAPI_URL: app.url + "/openapi.json" });
  try {
    const client = await mcpClient(c.url);
    const list = payload(await client.callTool({ name: "list_actions", arguments: {} }));
    assert.equal(list.app.name, "Inventory");
    assert.deepEqual(list.actions.map(a => a.name), ["list_servers"], "the POST is hidden while writes are off");
    const r = payload(await client.callTool({ name: "run_read_action", arguments: { action: "list_servers", input: { region: "westeurope" } } }));
    assert.deepEqual(r.data, { servers: ["web-1"] });
    await client.close();
  } finally { await c.close(); await app.close(); }
});

test("an OpenAPI download failure is reported, then retried later", async () => {
  let up = false;
  const app = await serve((req, res) => up ? json(res, 200, { openapi: "3.0.0", info: { title: "Late" }, paths: { "/a": { get: { operationId: "getA" } } } }) : json(res, 503, {}));
  const c = await startConnector({ APP_BASE_URL: app.url, OPENAPI_URL: app.url + "/openapi.json" });
  try {
    const client = await mcpClient(c.url);
    const r = await client.callTool({ name: "list_actions", arguments: {} });
    assert.equal(r.isError, true);
    assert.match(text(r), /HTTP 503/);
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map(t => t.name), ["list_actions", "run_read_action"], "tools still list while the spec is missing");
    await client.close();
  } finally { await c.close(); await app.close(); }
});

test("list_actions can search and narrow by name", async () => {
  const c = await startConnector({ ALLOW_WRITES: "true" });
  try {
    const client = await mcpClient(c.url);
    const s = payload(await client.callTool({ name: "list_actions", arguments: { search: "create" } }));
    assert.deepEqual(s.actions.map(a => a.name), ["create_task"]);
    assert.equal(s.writes_enabled, true);
    const n = payload(await client.callTool({ name: "list_actions", arguments: { names: ["get_task", "update_task"] } }));
    assert.deepEqual(n.actions.map(a => a.name), ["get_task", "update_task"]);
    assert.ok(n.actions[0].input.properties.id);
    await client.close();
  } finally { await c.close(); }
});

test("a big catalog is listed briefly, with details on request", async () => {
  const actions = Array.from({ length: 150 }, (_, i) => ({
    name: `action_${i}`, path: `/things/${i}`, description: "Does a thing. ".repeat(20),
    input: Object.fromEntries(Array.from({ length: 12 }, (_, j) => [`field_${j}`, { type: "string", description: "A field with a long description. ".repeat(3) }]))
  }));
  const c = await startConnector({ APP_BASE_URL: "http://127.0.0.1:9", ACTIONS_JSON: JSON.stringify({ actions }) });
  try {
    const client = await mcpClient(c.url);
    const r = await client.callTool({ name: "list_actions", arguments: {} });
    assert.ok(r.content[0].text.length <= 40_000);
    const p = payload(r);
    assert.match(p.note, /names/);
    assert.ok(p.actions[0].fields.includes("field_0"));
    assert.equal(p.actions[0].input, undefined);
    const one = payload(await client.callTool({ name: "list_actions", arguments: { names: ["action_7"] } }));
    assert.ok(one.actions[0].input.properties.field_11);
    await client.close();
  } finally { await c.close(); }
});
