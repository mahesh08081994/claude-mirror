// Small HTTP helpers shared by the OpenAPI loader and the app caller.
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
export const VERSION = pkg.version;
export const UA = `app-connector/${VERSION}`;

/** Reads a fetch Response body, keeping at most `max` bytes. */
export async function readCapped(res, max) {
  if (!res.body) return { buf: new Uint8Array(0), truncated: false };
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0, truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.length > max) { chunks.push(value.subarray(0, max - n)); n = max; truncated = true; break; }
      chunks.push(value); n += value.length;
    }
  } finally {
    if (truncated) await reader.cancel().catch(() => {});
  }
  const buf = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.length; }
  return { buf, truncated };
}

/**
 * fetch() that never follows a redirect to another origin (so credentials
 * can't leak to another site) and follows same-origin redirects only for
 * the listed methods. Returns { res, url, blocked } where blocked=true means
 * a redirect was refused.
 */
export async function fetchSameOrigin(url, init, { fetchImpl = fetch, follow = ["GET"], maxRedirects = 3 } = {}) {
  const origin = new URL(url).origin;
  let current = new URL(url);
  for (let hop = 0; ; hop++) {
    const res = await fetchImpl(current, { ...init, redirect: "manual" });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      let next = null;
      try { next = new URL(loc, current); } catch { /* unusable Location */ }
      const method = (init.method || "GET").toUpperCase();
      if (next && next.origin === origin && follow.includes(method) && hop < maxRedirects) {
        await res.body?.cancel().catch(() => {});
        current = next;
        continue;
      }
      await res.body?.cancel().catch(() => {});
      return { res, url: current, blocked: true };
    }
    return { res, url: current, blocked: false };
  }
}

export function isTextType(ct) {
  return !ct || ct.startsWith("text/") || /^application\/(json|xml|yaml|x-yaml|javascript|x-ndjson|problem\+json|problem\+xml|x-www-form-urlencoded|graphql-response\+json)$/.test(ct) || /\+(json|xml)$/.test(ct);
}
export const isJsonType = ct => /^application\/(json|x-ndjson)$/.test(ct) || /\+json$/.test(ct);
