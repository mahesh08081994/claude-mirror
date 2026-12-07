import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";

const T = "x".repeat(32);

test("demo mode needs only a token", () => {
  const { cfg, errors } = loadConfig({ CONNECTOR_TOKEN: T });
  assert.deepEqual(errors, []);
  assert.equal(cfg.mode, "demo");
  assert.equal(cfg.allowWrites, false);
  assert.equal(cfg.port, 8080);
});

test("a missing or short token is refused unless ALLOW_NO_AUTH is set", () => {
  assert.match(loadConfig({}).errors.join(), /CONNECTOR_TOKEN is required/);
  assert.match(loadConfig({ CONNECTOR_TOKEN: "short" }).errors.join(), /at least 24/);
  assert.deepEqual(loadConfig({ ALLOW_NO_AUTH: "true" }).errors, []);
});

test("several tokens can be given for rotation", () => {
  const { cfg } = loadConfig({ CONNECTOR_TOKEN: `${T},${"y".repeat(30)}` });
  assert.equal(cfg.tokens.length, 2);
});

test("APP_BASE_URL must be https without credentials, query or fragment", () => {
  const base = { CONNECTOR_TOKEN: T, OPENAPI_URL: "https://x/openapi.json" };
  assert.match(loadConfig({ ...base, APP_BASE_URL: "http://api.example.com" }).errors.join(), /https/);
  assert.deepEqual(loadConfig({ ...base, APP_BASE_URL: "http://localhost:3000", ALLOW_HTTP: "1" }).errors, []);
  assert.match(loadConfig({ ...base, APP_BASE_URL: "https://u:p@api.example.com" }).errors.join(), /user name or password/);
  assert.match(loadConfig({ ...base, APP_BASE_URL: "https://api.example.com/?key=1" }).errors.join(), /can't contain \? or #/);
  assert.match(loadConfig({ ...base, APP_BASE_URL: "not a url" }).errors.join(), /valid URL/);
});

test("modes: actions, openapi, and what's required with each", () => {
  assert.equal(loadConfig({ CONNECTOR_TOKEN: T, APP_BASE_URL: "https://a.example", ACTIONS_JSON: "{}" }).cfg.mode, "actions");
  assert.equal(loadConfig({ CONNECTOR_TOKEN: T, APP_BASE_URL: "https://a.example", OPENAPI_URL: "https://a.example/o.json" }).cfg.mode, "openapi");
  assert.match(loadConfig({ CONNECTOR_TOKEN: T, ACTIONS_JSON: "{}" }).errors.join(), /APP_BASE_URL is required/);
  assert.match(loadConfig({ CONNECTOR_TOKEN: T, APP_BASE_URL: "https://a.example" }).errors.join(), /nothing says what/);
  assert.match(loadConfig({ CONNECTOR_TOKEN: T, APP_BASE_URL: "https://a.example", ACTIONS_JSON: "{}", OPENAPI_URL: "https://a.example/o" }).errors.join(), /not both/);
  assert.equal(loadConfig({ CONNECTOR_TOKEN: T, DEMO_MODE: "true", APP_BASE_URL: "https://a.example", ACTIONS_JSON: "{}" }).cfg.mode, "demo");
});

test("headers and numbers are checked", () => {
  assert.match(loadConfig({ CONNECTOR_TOKEN: T, APP_AUTH_HEADER: "Bad Header" }).errors.join(), /valid header name/);
  assert.match(loadConfig({ CONNECTOR_TOKEN: T, APP_AUTH_VALUE: "a\r\nX-Evil: 1" }).errors.join(), /line breaks/);
  assert.match(loadConfig({ CONNECTOR_TOKEN: T, APP_HEADERS_JSON: "[1]" }).errors.join(), /APP_HEADERS_JSON/);
  assert.match(loadConfig({ CONNECTOR_TOKEN: T, APP_HEADERS_JSON: '{"X-A":"1\\n2"}' }).errors.join(), /APP_HEADERS_JSON/);
  assert.deepEqual(loadConfig({ CONNECTOR_TOKEN: T, APP_HEADERS_JSON: '{"X-Tenant":"abc"}' }).cfg.extraHeaders, { "X-Tenant": "abc" });
  assert.match(loadConfig({ CONNECTOR_TOKEN: T, UPSTREAM_TIMEOUT_MS: "5" }).errors.join(), /UPSTREAM_TIMEOUT_MS/);
  assert.match(loadConfig({ CONNECTOR_TOKEN: T, PORT: "abc" }).errors.join(), /PORT/);
});

test("ALLOW_WRITES accepts the usual true values only", () => {
  for (const v of ["true", "TRUE", "1", "yes", "on"]) assert.equal(loadConfig({ CONNECTOR_TOKEN: T, ALLOW_WRITES: v }).cfg.allowWrites, true, v);
  for (const v of ["", "false", "0", "no", "maybe"]) assert.equal(loadConfig({ CONNECTOR_TOKEN: T, ALLOW_WRITES: v }).cfg.allowWrites, false, v);
});
