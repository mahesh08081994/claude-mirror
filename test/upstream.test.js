import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRequest, callApp, AppCallError } from "../src/upstream.js";
import { parseActionsConfig } from "../src/actions.js";
import { loadConfig } from "../src/config.js";
import { serve, json } from "./helpers.js";

const acts = parseActionsConfig(JSON.stringify({ actions: [
  { name: "get_item", path: "/items/{id}", input: { id: { type: "string" } } },
  { name: "find", path: "/items", input: { q: { type: "string" }, tag: { type: "array", items: { type: "string" } }, open: { type: "boolean" } } },
  { name: "add", method: "POST", path: "/items/{id}/notes", input: { id: { type: "string" }, text: { type: "string" } } },
  { name: "replace", method: "PUT", path: "/items/{id}", bodyParam: "item", input: { id: { type: "string" }, item: { type: "object" } } }
] })).actions;
const A = Object.fromEntries(acts.map(a => [a.name, a]));
const cfgFor = (url, extra = {}) => loadConfig({ CONNECTOR_TOKEN: "x".repeat(30), ALLOW_HTTP: "true", APP_BASE_URL: url, ACTIONS_JSON: "{}", ...extra }).cfg;

test("path values are encoded and can't escape the base path", () => {
  const cfg = cfgFor("https://api.example.com/v1");
  assert.equal(buildRequest(A.get_item, { id: "a b?c#d" }, cfg).url.href, "https://api.example.com/v1/items/a%20b%3Fc%23d");
  for (const bad of ["..", ".", "../admin", "a/b", "a\\b", "x\u0000"]) {
    assert.throws(() => buildRequest(A.get_item, { id: bad }, cfg), AppCallError, JSON.stringify(bad));
  }
  assert.throws(() => buildRequest(A.get_item, { id: { $gt: "" } }, cfg), /text or a number/);
  assert.throws(() => buildRequest(A.get_item, {}, cfg), /required/);
});

test("query lists repeat the key; objects aren't allowed in the query", () => {
  const cfg = cfgFor("https://api.example.com");
  const r = buildRequest(A.find, { q: "disk full", tag: ["a", "b"], open: true }, cfg);
  assert.equal(r.url.search, "?q=disk+full&tag=a&tag=b&open=true");
  assert.equal(r.body, undefined);
  assert.throws(() => buildRequest(A.find, { q: { nested: 1 } }, cfg), /must be text/);
});

test("bodies: remaining fields, or one field as the whole body", () => {
  const cfg = cfgFor("https://api.example.com");
  const r = buildRequest(A.add, { id: "7", text: "hi" }, cfg);
  assert.equal(r.method, "POST");
  assert.deepEqual(JSON.parse(r.body), { text: "hi" });
  assert.equal(r.headers["content-type"], "application/json");
  const p = buildRequest(A.replace, { id: "7", item: { a: 1 } }, cfg);
  assert.deepEqual(JSON.parse(p.body), { a: 1 });
});

test("the app's auth and extra headers are sent; the auth header wins", () => {
  const cfg = cfgFor("https://api.example.com", { APP_AUTH_HEADER: "X-Api-Key", APP_AUTH_VALUE: "k1", APP_HEADERS_JSON: '{"X-Tenant":"t1","x-api-key":"overridden?"}' });
  const h = buildRequest(A.get_item, { id: "1" }, cfg).headers;
  assert.equal(h["x-api-key"], "k1");
  assert.equal(h["x-tenant"], "t1");
});

test("calls the app and reads JSON, text, binary and errors", async () => {
  const s = await serve((req, res) => {
    if (req.url.startsWith("/items/json")) return json(res, 200, { id: "json", ok: true });
    if (req.url.startsWith("/items/text")) { res.writeHead(200, { "content-type": "text/plain" }); return res.end("plain words"); }
    if (req.url.startsWith("/items/bin")) { res.writeHead(200, { "content-type": "application/pdf", "content-length": "4" }); return res.end(Buffer.from([1, 2, 3, 4])); }
    if (req.url.startsWith("/items/big")) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ x: "y".repeat(5000) })); }
    if (req.url.startsWith("/items/empty")) { res.writeHead(204); return res.end(); }
    return json(res, 404, { error: "not found" });
  });
  try {
    const cfg = cfgFor(s.url, { MAX_RESPONSE_BYTES: "1000", APP_AUTH_VALUE: "Bearer app-secret" });
    assert.deepEqual(await callApp(A.get_item, { id: "json" }, cfg), { ok: true, status: 200, data: { id: "json", ok: true } });
    assert.equal(s.seen.at(-1).headers.authorization, "Bearer app-secret");
    assert.equal((await callApp(A.get_item, { id: "text" }, cfg)).text, "plain words");
    const bin = await callApp(A.get_item, { id: "bin" }, cfg);
    assert.equal(bin.content_type, "application/pdf");
    assert.equal(bin.bytes, 4);
    assert.equal(bin.data, undefined);
    const big = await callApp(A.get_item, { id: "big" }, cfg);
    assert.equal(big.truncated, true);
    assert.equal(big.text.length, 1000);
    assert.deepEqual(await callApp(A.get_item, { id: "empty" }, cfg), { ok: true, status: 204, data: null });
    const nf = await callApp(A.get_item, { id: "nope" }, cfg);
    assert.equal(nf.ok, false);
    assert.equal(nf.status, 404);
    assert.deepEqual(nf.data, { error: "not found" });
  } finally { await s.close(); }
});

test("same-address redirects are followed for reads; others are refused", async () => {
  const s = await serve((req, res) => {
    if (req.url === "/items/old") { res.writeHead(301, { location: "/items/new" }); return res.end(); }
    if (req.url === "/items/away") { res.writeHead(302, { location: "https://evil.example/steal" }); return res.end(); }
    if (req.url === "/items/new") return json(res, 200, { moved: true });
    if (req.url === "/items/x/notes") { res.writeHead(307, { location: "/items/y/notes" }); return res.end(); }
    return json(res, 404, {});
  });
  try {
    const cfg = cfgFor(s.url, { APP_AUTH_VALUE: "Bearer s" });
    assert.deepEqual((await callApp(A.get_item, { id: "old" }, cfg)).data, { moved: true });
    const away = await callApp(A.get_item, { id: "away" }, cfg);
    assert.equal(away.ok, false);
    assert.match(away.error, /redirect/);
    const post = await callApp(A.add, { id: "x", text: "t" }, cfg);
    assert.equal(post.ok, false, "writes don't follow redirects");
    assert.equal(s.seen.filter(r => r.url === "/items/y/notes").length, 0);
  } finally { await s.close(); }
});

test("timeouts and unreachable apps give clear messages", async () => {
  const s = await serve(async (req, res) => { await new Promise(r => setTimeout(r, 1500)); json(res, 200, {}); });
  try {
    await assert.rejects(callApp(A.get_item, { id: "slow" }, cfgFor(s.url, { UPSTREAM_TIMEOUT_MS: "1000" })), /didn't answer within 1 seconds/);
  } finally { await s.close(); }
  await assert.rejects(callApp(A.get_item, { id: "x" }, cfgFor("http://127.0.0.1:9")), /Couldn't reach the app/);
});

test("a cancelled request stops", async () => {
  const s = await serve(async (req, res) => { await new Promise(r => setTimeout(r, 1000)); json(res, 200, {}); });
  try {
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 100);
    await assert.rejects(callApp(A.get_item, { id: "x" }, cfgFor(s.url), { signal: ctl.signal }), /cancelled/);
  } finally { await s.close(); }
});
