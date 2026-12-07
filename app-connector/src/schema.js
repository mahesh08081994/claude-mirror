// JSON Schema helpers: tidy schemas that come from config or OpenAPI, and check
// the input Claude sends against them before anything reaches the app.
import Ajv from "ajv";

const KEEP = new Set([
  "type", "properties", "required", "items", "enum", "const", "description", "title", "format", "default",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "pattern",
  "minItems", "maxItems", "uniqueItems", "additionalProperties", "allOf", "anyOf", "oneOf", "minProperties", "maxProperties"
]);
const TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);

function okRegex(p) { try { new RegExp(p, "u"); return true; } catch { return false; } }

/**
 * Returns a cleaned copy of a schema: unknown keywords dropped, OpenAPI's
 * `nullable` turned into a JSON Schema type list, and (for request schemas)
 * read-only properties removed because the server sets those itself.
 */
export function cleanSchema(s, opts = {}) {
  const { depth = 0, maxDepth = 6, request = true } = opts;
  if (!s || typeof s !== "object" || Array.isArray(s)) return {};
  if (depth > maxDepth) {
    const t = typeof s.type === "string" && TYPES.has(s.type) ? s.type : null;
    return t ? { type: t, ...(typeof s.description === "string" ? { description: s.description.slice(0, 200) } : {}) } : {};
  }
  const next = { depth: depth + 1, maxDepth, request };
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (!KEEP.has(k)) continue;
    switch (k) {
      case "type":
        if (typeof v === "string" && TYPES.has(v)) out.type = v;
        else if (Array.isArray(v)) { const t = v.filter(x => TYPES.has(x)); if (t.length) out.type = t; }
        break;
      case "properties":
        if (v && typeof v === "object" && !Array.isArray(v)) {
          const props = {};
          for (const [pk, pv] of Object.entries(v)) {
            if (request && pv && typeof pv === "object" && pv.readOnly === true) continue;
            props[pk] = cleanSchema(pv, next);
          }
          out.properties = props;
        }
        break;
      case "required":
        if (Array.isArray(v)) out.required = [...new Set(v.filter(x => typeof x === "string"))];
        break;
      case "items":
        out.items = Array.isArray(v) ? {} : cleanSchema(v, next);
        break;
      case "additionalProperties":
        out.additionalProperties = typeof v === "boolean" ? v : cleanSchema(v, next);
        break;
      case "allOf": case "anyOf": case "oneOf":
        if (Array.isArray(v) && v.length) out[k] = v.slice(0, 20).map(x => cleanSchema(x, next));
        break;
      case "enum":
        if (Array.isArray(v) && v.length) out.enum = v.slice(0, 200);
        break;
      case "description": case "title":
        if (typeof v === "string" && v.trim()) out[k] = v.trim().slice(0, 300);
        break;
      case "pattern":
        if (typeof v === "string" && okRegex(v)) out.pattern = v;
        break;
      case "format":
        if (typeof v === "string") out.format = v;
        break;
      default:
        if (v === null || ["number", "string", "boolean"].includes(typeof v) || k === "default" || k === "const") out[k] = v;
    }
  }
  if (s.nullable === true && out.type) out.type = [...new Set([...(Array.isArray(out.type) ? out.type : [out.type]), "null"])];
  if (out.required && out.properties) out.required = out.required.filter(r => r in out.properties);
  if (out.required && !out.required.length) delete out.required;
  return out;
}

export const schemaSize = s => JSON.stringify(s ?? {}).length;

/** Cleans a schema, simplifying deep nesting until it fits in `limit` characters. */
export function fitSchema(s, limit = 6000, request = true) {
  for (const maxDepth of [6, 3, 1]) {
    const c = cleanSchema(s, { maxDepth, request });
    if (schemaSize(c) <= limit) return c;
  }
  const t = s && typeof s === "object" && typeof s.type === "string" && TYPES.has(s.type) ? s.type : "object";
  return { type: t, description: "A JSON value. Its full shape is too large to show here; see the app's API documentation." };
}

const ajv = new Ajv({ allErrors: true, strict: false, coerceTypes: true, useDefaults: true, validateFormats: false, allowUnionTypes: true });
const compiled = new WeakMap();

/** Returns a compiled validator. A schema Ajv can't compile falls back to "any object" and says why. */
export function validator(schema) {
  let v = compiled.get(schema);
  if (!v) {
    try { v = ajv.compile(schema); }
    catch (e) { v = ajv.compile({ type: "object" }); v.broken = String(e?.message || e).slice(0, 200); }
    compiled.set(schema, v);
  }
  return v;
}

function field(path) { return path ? path.replace(/^\//, "").replace(/\//g, ".") : "input"; }

/** Checks `data` (a copy is made) and returns { ok, value, problems }. */
export function validateInput(schema, data) {
  const value = structuredClone(data ?? {});
  const v = validator(schema);
  if (v(value)) return { ok: true, value, problems: [] };
  const problems = [];
  for (const e of v.errors || []) {
    const f = field(e.instancePath);
    let msg;
    if (e.keyword === "required") msg = `missing required field "${(f === "input" ? "" : f + ".") + e.params.missingProperty}"`;
    else if (e.keyword === "additionalProperties") msg = `unknown field "${(f === "input" ? "" : f + ".") + e.params.additionalProperty}"`;
    else if (e.keyword === "enum") msg = `${f} must be one of: ${(e.params.allowedValues || []).slice(0, 20).map(x => JSON.stringify(x)).join(", ")}`;
    else if (e.keyword === "type") msg = `${f} must be ${e.params.type}`;
    else msg = `${f} ${e.message}`;
    if (!problems.includes(msg)) problems.push(msg);
    if (problems.length >= 8) break;
  }
  return { ok: false, value, problems };
}
