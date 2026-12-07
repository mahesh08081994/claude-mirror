// The action catalog: what the connector may do in your app, from a simple
// actions.json file (ACTIONS_JSON), from your app's OpenAPI spec, or the demo.
import { cleanSchema, validator } from "./schema.js";

export const NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);
export const MAX_ACTIONS = 200;

export class ConfigError extends Error {
  constructor(problems) { super(problems.join("\n")); this.name = "ConfigError"; this.problems = problems; }
}

const str = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** Placeholder names in a path like /tickets/{id}/comments. */
export function placeholders(path) { return [...String(path).matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(m => m[1]); }

/** Problems with an action path, or [] when it's fine. */
export function checkPath(path) {
  const p = [];
  if (typeof path !== "string" || !path.startsWith("/")) return ['"path" must start with "/", like "/tickets/{id}".'];
  if (/[?#\s\\]/.test(path)) p.push('"path" can\'t contain "?", "#", spaces or backslashes. Query fields go in "input".');
  const rest = path.replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, "x");
  if (/[{}]/.test(rest)) p.push('"path" has a "{" or "}" that isn\'t a placeholder like {id}.');
  if (rest.split("/").some(seg => seg === "." || seg === "..")) p.push('"path" can\'t contain "." or ".." segments.');
  if (path.length > 300) p.push('"path" is too long.');
  return p;
}

/** Turns one entry of actions.json into a checked action, or records problems. */
function normalizeAction(d, i, problems) {
  const where = `Action ${i + 1}${typeof d?.name === "string" ? ` ("${d.name}")` : ""}`;
  if (!d || typeof d !== "object" || Array.isArray(d)) { problems.push(`${where} must be an object.`); return null; }
  const before = problems.length;
  const name = d.name;
  if (typeof name !== "string" || !NAME_RE.test(name)) problems.push(`${where}: "name" must use lowercase letters, digits and underscores, start with a letter, and be at most 64 characters.`);
  const method = String(d.method ?? "GET").toUpperCase();
  if (!METHODS.has(method)) problems.push(`${where}: "method" must be GET, POST, PUT, PATCH or DELETE.`);
  const path = d.path;
  for (const p of checkPath(path)) problems.push(`${where}: ${p}`);

  let props = {}, required = [];
  const inp = d.input ?? {};
  if (!inp || typeof inp !== "object" || Array.isArray(inp)) problems.push(`${where}: "input" must be an object that lists the fields, like {"id": {"type": "string"}}.`);
  else if (inp.type === "object" && inp.properties && typeof inp.properties === "object") { props = inp.properties; required = Array.isArray(inp.required) ? [...inp.required] : []; }
  else props = inp;
  if (Array.isArray(d.required)) required.push(...d.required);
  else if (d.required != null) problems.push(`${where}: "required" must be a list of field names.`);

  const properties = {};
  for (const [k, v] of Object.entries(props)) {
    if (!FIELD_RE.test(k)) { problems.push(`${where}: field name "${k}" isn't allowed (use letters, digits, "_", "-" or ".").`); continue; }
    if (!v || typeof v !== "object" || Array.isArray(v)) { problems.push(`${where}: field "${k}" needs a schema object, like {"type": "string"}.`); continue; }
    properties[k] = cleanSchema(v, { request: false });
  }
  const pathParams = typeof path === "string" ? placeholders(path) : [];
  for (const p of pathParams) {
    properties[p] ??= { type: "string" };
    if (!required.includes(p)) required.push(p);
  }
  required = [...new Set(required.filter(r => typeof r === "string"))];
  for (const r of required) if (!properties[r]) problems.push(`${where}: required field "${r}" isn't listed in "input".`);

  const isBody = BODY_METHODS.has(method);
  let query = null;
  if (d.query != null) {
    if (!Array.isArray(d.query)) problems.push(`${where}: "query" must be a list of field names.`);
    else { query = d.query.filter(x => typeof x === "string"); for (const q of query) if (!properties[q]) problems.push(`${where}: query field "${q}" isn't listed in "input".`); }
  }
  const bodyParam = typeof d.bodyParam === "string" ? d.bodyParam : null;
  if (bodyParam && !properties[bodyParam]) problems.push(`${where}: "bodyParam" names "${bodyParam}", which isn't listed in "input".`);
  if (bodyParam && !isBody) problems.push(`${where}: "bodyParam" only works with POST, PUT or PATCH.`);
  const rest = Object.keys(properties).filter(k => !pathParams.includes(k));
  const queryParams = isBody ? (query ?? []) : rest;
  const bodyProps = isBody && !bodyParam ? rest.filter(k => !queryParams.includes(k)) : [];

  if (d.kind != null && d.kind !== "read" && d.kind !== "write") problems.push(`${where}: "kind" must be "read" or "write".`);
  const kind = d.kind === "read" || d.kind === "write" ? d.kind : method === "GET" ? "read" : "write";
  if (kind === "read" && method === "DELETE") problems.push(`${where}: a DELETE action can't be marked "read".`);

  const inputSchema = { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false };
  const v = validator(inputSchema);
  if (v.broken) problems.push(`${where}: its input fields couldn't be read (${v.broken}).`);
  if (problems.length > before) return null;
  return {
    name, kind, method, path, pathParams, queryParams, bodyParam, bodyProps, inputSchema, origin: "config",
    description: str(d.description, 500) || `${method} ${path}`
  };
}

/** Parses ACTIONS_JSON. Throws ConfigError listing every problem found. */
export function parseActionsConfig(text, cfg = {}) {
  let doc;
  try { doc = JSON.parse(text); } catch (e) { throw new ConfigError([`ACTIONS_JSON isn't valid JSON: ${e.message}`]); }
  const defs = Array.isArray(doc) ? doc : doc?.actions;
  if (!Array.isArray(defs) || !defs.length) throw new ConfigError(['ACTIONS_JSON needs an "actions" list with at least one action.']);
  const problems = [];
  if (defs.length > MAX_ACTIONS) problems.push(`There are ${defs.length} actions; the limit is ${MAX_ACTIONS}.`);
  const actions = [];
  defs.slice(0, MAX_ACTIONS).forEach((d, i) => { const a = normalizeAction(d, i, problems); if (a) actions.push(a); });
  const seen = new Set();
  for (const a of actions) { if (seen.has(a.name)) problems.push(`Two actions are named "${a.name}". Names must be unique.`); seen.add(a.name); }
  if (problems.length) throw new ConfigError(problems);
  const app = { name: cfg.appName || str(doc?.app?.name, 80) || "your app", description: str(doc?.app?.description, 300) };
  return { app, actions };
}

/** Applies READ_ACTIONS: actions named there count as read-only (never DELETE). */
export function applyReadOverrides(actions, names = []) {
  const set = new Set(names.map(n => n.toLowerCase()));
  for (const a of actions) if (set.has(a.name) || (a.operationId && set.has(a.operationId.toLowerCase()))) { if (a.method !== "DELETE") a.kind = "read"; }
  return actions;
}

export class Catalog {
  constructor({ app, actions, mode, warnings = [] }) {
    this.app = app; this.actions = actions; this.mode = mode; this.warnings = warnings;
    this.byName = new Map(actions.map(a => [a.name, a]));
  }
  get(name) { return this.byName.get(name); }
  ofKind(kind) { return this.actions.filter(a => a.kind === kind); }
}

function lev(a, b) {
  if (Math.abs(a.length - b.length) > 6) return 99;
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
  }
  return d[b.length];
}

/** Up to five action names that look like `name`. */
export function similar(name, actions) {
  const n = String(name ?? "").toLowerCase();
  return actions.map(a => {
    const x = a.name;
    const score = x === n ? 0 : x.includes(n) || n.includes(x) ? 1 : lev(n, x) <= 3 ? 2 : n.split("_").some(w => w.length > 2 && x.includes(w)) ? 3 : 9;
    return { x, score };
  }).filter(s => s.score < 9).sort((a, b) => a.score - b.score).slice(0, 5).map(s => s.x);
}
