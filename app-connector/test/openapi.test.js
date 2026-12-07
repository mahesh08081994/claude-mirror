import { test } from "node:test";
import assert from "node:assert/strict";
import { specFromText, actionsFromSpec, loadOpenApi, toName } from "../src/openapi.js";
import { loadConfig } from "../src/config.js";
import { serve, json } from "./helpers.js";

const SPEC3 = `
openapi: 3.0.3
info:
  title: Ticket API
  description: Tickets for the operations team
paths:
  /tickets:
    get:
      operationId: listTickets
      summary: List tickets
      tags: [tickets]
      parameters:
        - $ref: '#/components/parameters/Status'
        - name: limit
          in: query
          schema: { type: integer, minimum: 1, maximum: 100 }
    post:
      operationId: createTicket
      summary: Create a ticket
      tags: [tickets]
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: '#/components/schemas/NewTicket' }
  /tickets/{id}:
    parameters:
      - name: id
        in: path
        required: true
        schema: { type: string }
    get:
      operationId: getTicket
      summary: Get a ticket
    delete:
      operationId: deleteTicket
      tags: [admin]
  /tickets/{id}/attachments:
    post:
      operationId: uploadAttachment
      requestBody:
        content:
          multipart/form-data:
            schema: { type: object }
  /old:
    get:
      operationId: oldThing
      deprecated: true
  /tree:
    get:
      summary: A recursive tree
      responses: {}
    put:
      requestBody:
        content:
          application/json:
            schema: { $ref: '#/components/schemas/Node' }
  /needs-header:
    get:
      operationId: needsHeader
      parameters:
        - { name: X-Tenant, in: header, required: true, schema: { type: string } }
components:
  parameters:
    Status:
      name: status
      in: query
      description: Filter by status
      schema: { type: string, enum: [open, closed], nullable: true }
  schemas:
    NewTicket:
      type: object
      required: [title]
      properties:
        id: { type: string, readOnly: true }
        title: { type: string, maxLength: 200 }
        priority: { type: string, enum: [low, high], example: low }
    Node:
      type: object
      properties:
        name: { type: string }
        children:
          type: array
          items: { $ref: '#/components/schemas/Node' }
`;

const SPEC2 = JSON.stringify({
  swagger: "2.0",
  info: { title: "Legacy API" },
  paths: {
    "/users/{userId}": {
      get: { operationId: "getUser", parameters: [{ name: "userId", in: "path", required: true, type: "integer" }] },
      put: { operationId: "updateUser", parameters: [{ name: "userId", in: "path", required: true, type: "integer" }, { name: "user", in: "body", required: true, schema: { $ref: "#/definitions/User" } }] }
    },
    "/upload": { post: { operationId: "upload", parameters: [{ name: "file", in: "formData", type: "file" }] } }
  },
  definitions: { User: { type: "object", properties: { name: { type: "string" } } } }
});

test("OpenAPI 3 YAML: names, kinds, params, bodies, refs and skips", () => {
  const { app, actions, skipped } = actionsFromSpec(specFromText(SPEC3), {});
  assert.equal(app.name, "Ticket API");
  const by = Object.fromEntries(actions.map(a => [a.name, a]));
  assert.deepEqual(Object.keys(by).sort(), ["create_ticket", "delete_ticket", "get_ticket", "get_tree", "list_tickets", "put_tree"]);
  assert.equal(by.list_tickets.kind, "read");
  assert.deepEqual(by.list_tickets.queryParams, ["status", "limit"]);
  assert.deepEqual(by.list_tickets.inputSchema.properties.status.type, ["string", "null"], "nullable becomes a type list");
  assert.equal(by.list_tickets.inputSchema.properties.status.description, "Filter by status");
  assert.equal(by.create_ticket.kind, "write");
  assert.equal(by.create_ticket.bodyParam, "body");
  assert.deepEqual(by.create_ticket.inputSchema.required, ["body"]);
  assert.equal(by.create_ticket.inputSchema.properties.body.properties.id, undefined, "read-only fields aren't sent");
  assert.equal(by.create_ticket.inputSchema.properties.body.properties.priority.example, undefined, "unknown keywords are dropped");
  assert.deepEqual(by.get_ticket.pathParams, ["id"], "path-level parameters apply to each operation");
  assert.equal(by.delete_ticket.kind, "write");
  assert.ok(JSON.stringify(by.put_tree.inputSchema).includes("nested structure"), "cycles stop");
  const reasons = Object.fromEntries(skipped.map(s => [s.operation, s.reason]));
  assert.match(reasons["POST /tickets/{id}/attachments"], /multipart/);
  assert.match(reasons["GET /old"], /deprecated/);
  assert.match(reasons["GET /needs-header"], /X-Tenant/);
});

test("a required header the connector already sends doesn't block the operation", () => {
  const { actions } = actionsFromSpec(specFromText(SPEC3), { extraHeaders: { "X-Tenant": "a" } });
  assert.ok(actions.some(a => a.name === "needs_header"));
});

test("OPENAPI_INCLUDE and OPENAPI_EXCLUDE filter by operationId, tag, path and method", () => {
  const names = cfg => actionsFromSpec(specFromText(SPEC3), cfg).actions.map(a => a.name).sort();
  assert.deepEqual(names({ openapiInclude: ["tag:tickets"] }), ["create_ticket", "list_tickets"]);
  assert.deepEqual(names({ openapiInclude: ["getTicket", "/tree"] }), ["get_ticket", "get_tree", "put_tree"]);
  assert.deepEqual(names({ openapiInclude: ["GET /tickets*"] }), ["get_ticket", "list_tickets"]);
  assert.ok(!names({ openapiExclude: ["tag:admin"] }).includes("delete_ticket"));
  assert.throws(() => actionsFromSpec(specFromText(SPEC3), { openapiInclude: ["nothing_matches"] }), /No operations matched/);
});

test("Swagger 2.0 JSON works, with body params and form data skipped", () => {
  const { app, actions, skipped } = actionsFromSpec(specFromText(SPEC2), { appName: "My App" });
  assert.equal(app.name, "My App", "APP_NAME wins over the spec title");
  const up = actions.find(a => a.name === "update_user");
  assert.equal(up.bodyParam, "body");
  assert.equal(up.inputSchema.properties.userId.type, "integer");
  assert.equal(up.inputSchema.properties.body.properties.name.type, "string");
  assert.match(skipped[0].reason, /form data/);
});

test("bad documents get clear errors", () => {
  assert.throws(() => specFromText("{bad json"), /isn't valid JSON/);
  assert.throws(() => specFromText("foo: [unclosed"), /isn't valid YAML/);
  assert.throws(() => specFromText("hello: world"), /OpenAPI 3 or Swagger 2.0/);
  assert.throws(() => specFromText("openapi: 3.1.0\ninfo: {}"), /no "paths"/);
});

test("YAML alias bombs are refused", () => {
  const bomb = ["openapi: 3.0.0", "paths: {}", "a: &a [x,x,x,x,x,x,x,x,x,x]"];
  for (let i = 0; i < 9; i++) bomb.push(`${String.fromCharCode(98 + i)}: &${String.fromCharCode(98 + i)} [*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)}]`);
  assert.throws(() => specFromText(bomb.join("\n")), /YAML/);
});

test("operation names are tidy", () => {
  assert.equal(toName("listTickets"), "list_tickets");
  assert.equal(toName("get /tickets/{id}/Comments"), "get_tickets_id_comments");
  assert.equal(toName("123go"), "op_123go");
});

test("the spec is downloaded with the app's auth only from the app's own address", async () => {
  const app = await serve((req, res) => json(res, 200, JSON.parse(JSON.stringify({ openapi: "3.0.0", info: { title: "Served" }, paths: { "/x": { get: { operationId: "getX" } } } }))));
  const other = await serve((req, res) => json(res, 200, { openapi: "3.0.0", info: { title: "Other" }, paths: { "/y": { get: { operationId: "getY" } } } }));
  try {
    const base = { CONNECTOR_TOKEN: "x".repeat(30), ALLOW_HTTP: "true", APP_AUTH_HEADER: "X-Api-Key", APP_AUTH_VALUE: "secret-key" };
    const same = loadConfig({ ...base, APP_BASE_URL: app.url, OPENAPI_URL: app.url + "/openapi.json" }).cfg;
    const r1 = await loadOpenApi(same);
    assert.equal(r1.actions[0].name, "get_x");
    assert.equal(app.seen[0].headers["x-api-key"], "secret-key");
    const cross = loadConfig({ ...base, APP_BASE_URL: app.url, OPENAPI_URL: other.url + "/openapi.json" }).cfg;
    await loadOpenApi(cross);
    assert.equal(other.seen[0].headers["x-api-key"], undefined, "no credentials to another address");
  } finally { await app.close(); await other.close(); }
});

test("download errors are explained", async () => {
  const s = await serve((req, res) => { if (req.url === "/moved") { res.writeHead(302, { location: "https://elsewhere.example/spec" }); res.end(); } else json(res, 404, {}); });
  try {
    const cfg = u => loadConfig({ CONNECTOR_TOKEN: "x".repeat(30), ALLOW_HTTP: "true", APP_BASE_URL: s.url, OPENAPI_URL: s.url + u }).cfg;
    await assert.rejects(loadOpenApi(cfg("/missing")), /HTTP 404/);
    await assert.rejects(loadOpenApi(cfg("/moved")), /redirects to another address/);
  } finally { await s.close(); }
});
