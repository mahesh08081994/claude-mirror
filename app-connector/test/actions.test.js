import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseActionsConfig, checkPath, similar, applyReadOverrides, ConfigError } from "../src/actions.js";

const one = a => JSON.stringify({ actions: [a] });

test("the example actions.json in config/ is valid", () => {
  const { app, actions } = parseActionsConfig(readFileSync(new URL("../config/actions.example.json", import.meta.url), "utf8"));
  assert.ok(app.name);
  assert.ok(actions.length >= 4);
  assert.ok(actions.some(a => a.kind === "read") && actions.some(a => a.kind === "write"));
});

test("GET fields go to the query; POST fields go to the JSON body; placeholders are path fields", () => {
  const { actions: [g] } = parseActionsConfig(one({ name: "find", path: "/items", input: { q: { type: "string" }, n: { type: "integer" } } }));
  assert.equal(g.kind, "read");
  assert.deepEqual(g.queryParams, ["q", "n"]);
  assert.deepEqual(g.bodyProps, []);
  const { actions: [p] } = parseActionsConfig(one({ name: "add_note", method: "post", path: "/items/{id}/notes", input: { text: { type: "string" }, dry: { type: "boolean" } }, required: ["text"], query: ["dry"] }));
  assert.equal(p.method, "POST");
  assert.equal(p.kind, "write");
  assert.deepEqual(p.pathParams, ["id"]);
  assert.deepEqual(p.queryParams, ["dry"]);
  assert.deepEqual(p.bodyProps, ["text"]);
  assert.deepEqual(p.inputSchema.required.sort(), ["id", "text"]);
  assert.equal(p.inputSchema.properties.id.type, "string");
  assert.equal(p.inputSchema.additionalProperties, false);
});

test("a POST can be marked read, a DELETE can't", () => {
  assert.equal(parseActionsConfig(one({ name: "search", method: "POST", path: "/search", kind: "read" })).actions[0].kind, "read");
  assert.throws(() => parseActionsConfig(one({ name: "zap", method: "DELETE", path: "/x/{id}", kind: "read" })), /can't be marked "read"/);
});

test("full JSON Schema form of input is accepted", () => {
  const { actions: [a] } = parseActionsConfig(one({ name: "s", path: "/s", input: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }));
  assert.deepEqual(a.inputSchema.required, ["q"]);
});

test("every problem is reported at once", () => {
  try {
    parseActionsConfig(JSON.stringify({ actions: [
      { name: "Bad Name", path: "/a" },
      { name: "b", method: "TRACE", path: "a" },
      { name: "c", path: "/c", required: ["missing"] },
      { name: "d", path: "/d/../e" },
      { name: "e", path: "/e?x=1" },
      { name: "f", path: "/f", input: { x: "string" } },
      { name: "g", method: "GET", path: "/g", bodyParam: "x", input: { x: { type: "object" } } }
    ] }));
    assert.fail("should throw");
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    const all = e.problems.join("\n");
    for (const re of [/"name" must use lowercase/, /"method" must be/, /must start with "\/"/, /required field "missing"/, /"\." or "\.\." segments/, /"\?"/, /needs a schema object/, /"bodyParam" only works/]) assert.match(all, re);
  }
});

test("duplicate names, empty lists and bad JSON are refused", () => {
  assert.throws(() => parseActionsConfig(JSON.stringify({ actions: [{ name: "a", path: "/a" }, { name: "a", path: "/b" }] })), /unique/);
  assert.throws(() => parseActionsConfig(JSON.stringify({ actions: [] })), /at least one/);
  assert.throws(() => parseActionsConfig("{nope"), /isn't valid JSON/);
});

test("checkPath catches unsafe paths", () => {
  assert.deepEqual(checkPath("/tickets/{id}/comments"), []);
  assert.ok(checkPath("tickets").length);
  assert.ok(checkPath("/a/./b").length);
  assert.ok(checkPath("/a/{id").length);
  assert.ok(checkPath("/a\\b").length);
});

test("READ_ACTIONS marks actions as read, but never a DELETE", () => {
  const acts = [{ name: "search", method: "POST", kind: "write" }, { name: "drop", method: "DELETE", kind: "write" }];
  applyReadOverrides(acts, ["search", "drop"]);
  assert.equal(acts[0].kind, "read");
  assert.equal(acts[1].kind, "write");
});

test("similar names are suggested", () => {
  const acts = ["list_tasks", "get_task", "create_task", "delete_comment"].map(name => ({ name }));
  assert.deepEqual(similar("list_task", acts).slice(0, 1), ["list_tasks"]);
  assert.ok(similar("task", acts).includes("get_task"));
  assert.deepEqual(similar("zzz", acts), []);
});

test("more than 200 actions are refused", () => {
  const many = Array.from({ length: 201 }, (_, i) => ({ name: `a${i}`, path: `/a/${i}` }));
  assert.throws(() => parseActionsConfig(JSON.stringify({ actions: many })), /limit is 200/);
});
