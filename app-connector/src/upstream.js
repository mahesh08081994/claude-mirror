// Calls your app's HTTP API for one action. Only the address in APP_BASE_URL is
// ever contacted, with the method and path from the action definition. Claude
// only fills in field values, and those are encoded so they can't change the path.
import { fetchSameOrigin, readCapped, isTextType, isJsonType, UA } from "./http.js";

export class AppCallError extends Error {
  constructor(msg) { super(msg); this.name = "AppCallError"; }
}

const SCALAR = v => ["string", "number", "boolean"].includes(typeof v);

/** Builds the request for an action. Throws AppCallError for unsafe or invalid values. */
export function buildRequest(action, input, cfg) {
  const base = new URL(cfg.baseUrl);
  const basePath = base.pathname.replace(/\/+$/, "");
  let path = action.path;
  for (const p of action.pathParams) {
    const v = input[p];
    if (v === undefined || v === null || v === "") throw new AppCallError(`"${p}" is required.`);
    if (!SCALAR(v)) throw new AppCallError(`"${p}" must be text or a number.`);
    const s = String(v);
    if (s === "." || s === ".." || /[/\\\u0000-\u001f\u007f]/.test(s)) throw new AppCallError(`"${p}" can't contain slashes, control characters or be "." or "..".`);
    if (s.length > 500) throw new AppCallError(`"${p}" is too long.`);
    path = path.split(`{${p}}`).join(encodeURIComponent(s));
  }
  const url = new URL(base.origin + basePath + path);
  if (url.origin !== base.origin || !(url.pathname === basePath || url.pathname.startsWith(basePath + "/"))) {
    throw new AppCallError("That request would leave the app's address, so it was blocked.");
  }
  for (const q of action.queryParams) {
    const v = input[q];
    if (v === undefined || v === null) continue;
    for (const x of Array.isArray(v) ? v : [v]) {
      if (x === undefined || x === null) continue;
      if (!SCALAR(x)) throw new AppCallError(`"${q}" must be text, a number, true/false, or a list of those.`);
      url.searchParams.append(q, String(x));
    }
  }
  let body;
  if (action.bodyParam) {
    if (input[action.bodyParam] !== undefined) body = JSON.stringify(input[action.bodyParam]);
  } else if (action.bodyProps.length) {
    const o = {};
    for (const k of action.bodyProps) if (input[k] !== undefined) o[k] = input[k];
    body = JSON.stringify(o);
  }
  const headers = appHeaders(cfg, "application/json, text/plain;q=0.9, */*;q=0.5");
  if (body !== undefined) headers["content-type"] = "application/json";
  return { url, method: action.method, headers, body };
}

/** Headers for requests to the app: your extra headers, then the auth header. */
export function appHeaders(cfg, accept) {
  const h = { accept, "user-agent": UA };
  for (const [k, v] of Object.entries(cfg.extraHeaders || {})) h[k.toLowerCase()] = v;
  if (cfg.authValue) h[cfg.authHeader.toLowerCase()] = cfg.authValue;
  return h;
}

/** Runs one action against the app. Returns { ok, status, data | text, ... }. */
export async function callApp(action, input, cfg, { signal, fetchImpl = fetch } = {}) {
  const req = buildRequest(action, input, cfg);
  const timeout = AbortSignal.timeout(cfg.timeoutMs);
  const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let got;
  try {
    got = await fetchSameOrigin(req.url, { method: req.method, headers: req.headers, body: req.body, signal: sig }, { fetchImpl });
  } catch (e) {
    if (signal?.aborted) throw new AppCallError("The request was cancelled.");
    if (timeout.aborted) throw new AppCallError(`The app didn't answer within ${Math.round(cfg.timeoutMs / 1000)} seconds.`);
    const code = e?.cause?.code || e?.code || "";
    throw new AppCallError(`Couldn't reach the app${code ? ` (${code})` : ""}. Check APP_BASE_URL and that the app is reachable from Azure.`);
  }
  const { res, blocked } = got;
  if (blocked) return { ok: false, status: res.status, error: "The app answered with a redirect to another address, which this connector doesn't follow." };
  const ct = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  let buf, truncated;
  try { ({ buf, truncated } = await readCapped(res, cfg.maxResponseBytes)); }
  catch { throw new AppCallError(timeout.aborted ? `The app didn't finish answering within ${Math.round(cfg.timeoutMs / 1000)} seconds.` : "The app's answer was cut off."); }
  const out = { ok: res.ok, status: res.status };
  if (!buf.length) { out.data = null; return out; }
  const looksText = isTextType(ct) && !(ct === "" && buf.subarray(0, 1024).includes(0));
  if (!looksText) {
    const len = Number(res.headers.get("content-length")) || undefined;
    return { ...out, content_type: ct, ...(len ? { bytes: len } : {}), note: "The app returned a file or binary data, which isn't shown here." };
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
  if (!truncated && (isJsonType(ct) || (ct === "" && /^\s*[[{]/.test(text)))) {
    try { out.data = JSON.parse(text); return out; } catch { /* fall through to text */ }
  }
  out.text = text;
  if (truncated) { out.truncated = true; out.note = `Only the first ${Math.round(cfg.maxResponseBytes / 1000)} KB of the answer is shown. Ask for fewer results if you need the rest.`; }
  return out;
}
