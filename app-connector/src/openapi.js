// Builds actions from your app's OpenAPI 3.x or Swagger 2.0 document (JSON or YAML).
// GET operations become read actions; everything else becomes a write action.
import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { cleanSchema, fitSchema, schemaSize } from "./schema.js";
import { ConfigError, MAX_ACTIONS, checkPath, placeholders } from "./actions.js";
import { fetchSameOrigin, readCapped } from "./http.js";
import { appHeaders } from "./upstream.js";

const OPS = ["get", "post", "put", "patch", "delete"];
const MAX_SPEC_BYTES = 5_000_000;

/** Parses spec text (JSON or YAML) and checks it's an OpenAPI/Swagger document. */
export function specFromText(text) {
  const t = String(text).replace(/^﻿/, "").trim();
  let doc;
  if (t.startsWith("{")) {
    try { doc = JSON.parse(t); } catch (e) { throw new ConfigError([`The OpenAPI document isn't valid JSON: ${e.message}`]); }
  } else {
    try { doc = parseYaml(t, { maxAliasCount: 50, prettyErrors: false }); }
    catch (e) { throw new ConfigError([`The OpenAPI document isn't valid YAML or JSON: ${String(e?.message || e).split("\n")[0]}`]); }
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new ConfigError(["The OpenAPI document is empty or not an object."]);
  const v3 = typeof doc.openapi === "string" && doc.openapi.startsWith("3.");
  const v2 = String(doc.swagger) === "2.0";
  if (!v3 && !v2) throw new ConfigError(['This doesn\'t look like an OpenAPI 3 or Swagger 2.0 document (it has no "openapi" or "swagger" field).']);
  if (!doc.paths || typeof doc.paths !== "object") throw new ConfigError(['The OpenAPI document has no "paths".']);
  return doc;
}

/** Local $ref resolver that inlines references, stopping at cycles and runaway sizes. */
function resolver(doc) {
  const get = ref => {
    if (typeof ref !== "string" || !ref.startsWith("#/")) return undefined; // only refs inside this document
    let cur = doc;
    for (const raw of ref.slice(2).split("/")) {
      const k = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
      if (cur && typeof cur === "object" && Object.hasOwn(cur, k)) cur = cur[k]; else return undefined;
    }
    return cur;
  };
  return (node, budget = { n: 20000 }) => {
    const walk = (x, stack, depth) => {
      if (--budget.n < 0 || depth > 40) return {};
      if (Array.isArray(x)) return x.map(y => walk(y, stack, depth + 1));
      if (!x || typeof x !== "object") return x;
      if (typeof x.$ref === "string") {
        if (stack.includes(x.$ref)) return { type: "object", description: "(nested structure)" };
        const target = get(x.$ref);
        return target === undefined ? {} : walk(target, [...stack, x.$ref], depth + 1);
      }
      const out = {};
      for (const [k, v] of Object.entries(x)) out[k] = walk(v, stack, depth + 1);
      return out;
    };
    return walk(node, [], 0);
  };
}

/** operationId or "get /tickets/{id}" -> "get_tickets_id". */
export function toName(s) {
  let n = String(s).replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!/^[a-z]/.test(n)) n = "op_" + n;
  return n.slice(0, 60).replace(/_+$/, "");
}

function glob(pat, s) {
  const re = new RegExp("^" + pat.split("*").map(p => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "i");
  return re.test(s);
}

/** OPENAPI_INCLUDE / OPENAPI_EXCLUDE entries: operationId, "tag:Name", "/path*" or "GET /path*". */
function matcher(pats) {
  return ({ id, path, method, tags }) => pats.some(raw => {
    const pat = raw.trim();
    if (/^tag:/i.test(pat)) { const t = pat.slice(4).trim().toLowerCase(); return (tags || []).some(x => String(x).toLowerCase() === t); }
    const m = pat.match(/^(GET|POST|PUT|PATCH|DELETE)\s+(\/.*)$/i);
    if (m) return m[1].toUpperCase() === method && glob(m[2], path);
    if (pat.startsWith("/")) return glob(pat, path);
    return !!id && (id.toLowerCase() === pat.toLowerCase() || toName(id) === toName(pat));
  });
}

function paramSchema(p, v2) {
  let s;
  if (v2) {
    const { type, format, items, enum: en, minimum, maximum, minLength, maxLength, pattern, default: def } = p;
    s = cleanSchema({ type, format, items, enum: en, minimum, maximum, minLength, maxLength, pattern, default: def });
  } else if (p.schema) s = cleanSchema(p.schema, { maxDepth: 3 });
  else s = { type: "string" };
  if (!s.type && !s.enum && !s.anyOf && !s.oneOf && !s.allOf) s.type = "string";
  const d = typeof p.description === "string" ? p.description.replace(/\s+/g, " ").trim().slice(0, 200) : "";
  if (d && !s.description) s.description = d;
  return s;
}

/** Converts a parsed spec into actions. Returns { app, actions, skipped }. */
export function actionsFromSpec(doc, cfg = {}) {
  const deref = resolver(doc);
  const v2 = String(doc.swagger) === "2.0";
  const include = cfg.openapiInclude?.length ? matcher(cfg.openapiInclude) : () => true;
  const exclude = cfg.openapiExclude?.length ? matcher(cfg.openapiExclude) : () => false;
  const known = new Set([String(cfg.authHeader || "authorization").toLowerCase(), ...Object.keys(cfg.extraHeaders || {}).map(k => k.toLowerCase())]);
  const actions = [], skipped = [], used = new Set();
  let total = 0;

  for (const [path, rawItem] of Object.entries(doc.paths)) {
    if (typeof path !== "string" || !path.startsWith("/")) continue;
    const item = deref(rawItem) || {};
    const shared = Array.isArray(item.parameters) ? item.parameters : [];
    for (const m of OPS) {
      const op = item[m];
      if (!op || typeof op !== "object") continue;
      const method = m.toUpperCase();
      const id = typeof op.operationId === "string" ? op.operationId : "";
      const label = `${method} ${path}`;
      const meta = { id, path, method, tags: Array.isArray(op.tags) ? op.tags : [] };
      if (!include(meta) || exclude(meta)) continue;
      total++;
      if (op.deprecated === true) { skipped.push({ operation: label, reason: "marked deprecated" }); continue; }
      const pathProblems = checkPath(path);
      if (pathProblems.length) { skipped.push({ operation: label, reason: pathProblems[0] }); continue; }

      const merged = new Map();
      for (const p of [...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])]) if (p && typeof p.name === "string" && typeof p.in === "string") merged.set(p.in + ":" + p.name, p);
      const properties = {}, required = [], pathParams = [], queryParams = [];
      let bodyParam = null, unsupported = "";
      for (const p of merged.values()) {
        if (p.in === "path") { properties[p.name] = paramSchema(p, v2); required.push(p.name); pathParams.push(p.name); }
        else if (p.in === "query") { if (properties[p.name]) continue; properties[p.name] = paramSchema(p, v2); if (p.required) required.push(p.name); queryParams.push(p.name); }
        else if (p.in === "body" && v2) { bodyParam = properties.body ? "request_body" : "body"; properties[bodyParam] = fitSchema(p.schema || {}, 6000); if (p.required) required.push(bodyParam); }
        else if (p.in === "formData") unsupported = "it takes form data, which this connector doesn't send";
        else if ((p.in === "header" || p.in === "cookie") && p.required && !known.has(p.name.toLowerCase())) unsupported = `it needs the ${p.in} "${p.name}"`;
      }
      for (const ph of placeholders(path)) if (!properties[ph]) { properties[ph] = { type: "string" }; required.push(ph); pathParams.push(ph); }
      if (!pathParams.every(n => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n))) unsupported ||= "a path parameter name isn't supported";
      if (!v2 && op.requestBody && typeof op.requestBody === "object") {
        const content = op.requestBody.content && typeof op.requestBody.content === "object" ? op.requestBody.content : {};
        const types = Object.keys(content);
        const jt = types.find(t => /^application\/([\w.-]+\+)?json\b/i.test(t)) || types.find(t => t === "*/*");
        if (jt) { bodyParam = properties.body ? "request_body" : "body"; properties[bodyParam] = fitSchema(content[jt]?.schema || {}, 6000); if (op.requestBody.required) required.push(bodyParam); }
        else if (types.length) unsupported ||= `its request body is ${types[0]}, which this connector doesn't send`;
      }
      if (bodyParam && method === "GET") { delete properties[bodyParam]; bodyParam = null; }
      if (unsupported) { skipped.push({ operation: label, reason: unsupported }); continue; }

      let name = toName(id || `${m}_${path}`);
      if (used.has(name)) { let i = 2; while (used.has(`${name}_${i}`)) i++; name = `${name}_${i}`; }
      used.add(name);
      const desc = [op.summary, op.description].filter(x => typeof x === "string" && x.trim()).map(x => x.replace(/\s+/g, " ").trim()).join(" — ").slice(0, 400);
      const req = [...new Set(required)].filter(r => Object.hasOwn(properties, r));
      const inputSchema = { type: "object", properties, ...(req.length ? { required: req } : {}), additionalProperties: false };
      if (bodyParam && schemaSize(inputSchema) > 12000) properties[bodyParam] = { type: "object", description: "The request body as JSON. Its full shape is too large to show; see the app's API documentation." };
      actions.push({
        name, kind: method === "GET" ? "read" : "write", method, path, pathParams, queryParams, bodyParam, bodyProps: [], inputSchema,
        origin: "openapi", operationId: id || undefined, description: desc || label
      });
      if (actions.length >= MAX_ACTIONS) break;
    }
    if (actions.length >= MAX_ACTIONS) { skipped.push({ operation: "(the rest)", reason: `more than ${MAX_ACTIONS} operations; narrow them with OPENAPI_INCLUDE` }); break; }
  }
  if (!actions.length) {
    throw new ConfigError([total ? `None of the ${total} matching operations could be used: ${skipped.slice(0, 3).map(s => `${s.operation} (${s.reason})`).join("; ")}.` : "No operations matched. Check OPENAPI_INCLUDE and OPENAPI_EXCLUDE."]);
  }
  const info = doc.info && typeof doc.info === "object" ? doc.info : {};
  const app = {
    name: cfg.appName || (typeof info.title === "string" ? info.title.trim().slice(0, 80) : "") || "your app",
    description: typeof info.description === "string" ? info.description.replace(/\s+/g, " ").trim().slice(0, 300) : ""
  };
  return { app, actions, skipped };
}

/** Loads OPENAPI_URL (https URL, or a file path for local testing) and builds actions. */
export async function loadOpenApi(cfg, { fetchImpl = fetch } = {}) {
  const src = cfg.openapiUrl;
  let text;
  if (/^https?:\/\//i.test(src)) {
    const u = new URL(src);
    if (u.protocol !== "https:" && !cfg.allowHttp) throw new ConfigError(["OPENAPI_URL must start with https://"]);
    const sameApp = cfg.baseUrl && new URL(cfg.baseUrl).origin === u.origin;
    const headers = sameApp ? appHeaders(cfg, "application/json, application/yaml;q=0.9, */*;q=0.5") : { accept: "application/json, application/yaml;q=0.9, */*;q=0.5" };
    let got;
    try { got = await fetchSameOrigin(u, { method: "GET", headers, signal: AbortSignal.timeout(cfg.timeoutMs || 20000) }, { fetchImpl }); }
    catch (e) { throw new ConfigError([`Couldn't download OPENAPI_URL (${e?.cause?.code || e?.name || "network error"}).`]); }
    if (got.blocked) throw new ConfigError(["OPENAPI_URL redirects to another address. Use the final address instead."]);
    if (!got.res.ok) throw new ConfigError([`Couldn't download OPENAPI_URL (HTTP ${got.res.status}).`]);
    const { buf, truncated } = await readCapped(got.res, MAX_SPEC_BYTES);
    if (truncated) throw new ConfigError(["The OpenAPI document is larger than 5 MB."]);
    text = new TextDecoder().decode(buf);
  } else {
    try { text = await readFile(src, "utf8"); } catch { throw new ConfigError([`Couldn't read the OpenAPI file "${src}".`]); }
  }
  return actionsFromSpec(specFromText(text), cfg);
}
