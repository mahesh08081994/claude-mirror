// Reads the connector's settings from environment variables and checks them.
// Nothing here logs or returns secret values.

const TCHAR = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/; // a valid HTTP header name

const bool = v => /^(1|true|yes|on)$/i.test(String(v ?? "").trim());
const list = v => String(v ?? "").split(",").map(s => s.trim()).filter(Boolean);

export function loadConfig(env = process.env) {
  const errors = [];
  const int = (name, def, min, max) => {
    const v = env[name];
    if (v == null || String(v).trim() === "") return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) { errors.push(`${name} must be a whole number from ${min} to ${max}.`); return def; }
    return n;
  };

  const cfg = {
    port: int("PORT", 8080, 1, 65535),
    tokens: list(env.CONNECTOR_TOKEN),
    allowNoAuth: bool(env.ALLOW_NO_AUTH),
    appName: String(env.APP_NAME ?? "").trim().slice(0, 80),
    baseUrl: String(env.APP_BASE_URL ?? "").trim(),
    authHeader: String(env.APP_AUTH_HEADER ?? "").trim() || "Authorization",
    authValue: String(env.APP_AUTH_VALUE ?? ""),
    extraHeaders: {},
    actionsJson: String(env.ACTIONS_JSON ?? "").trim(),
    openapiUrl: String(env.OPENAPI_URL ?? "").trim(),
    openapiInclude: list(env.OPENAPI_INCLUDE),
    openapiExclude: list(env.OPENAPI_EXCLUDE),
    readActions: list(env.READ_ACTIONS),
    allowWrites: bool(env.ALLOW_WRITES),
    allowHttp: bool(env.ALLOW_HTTP),
    timeoutMs: int("UPSTREAM_TIMEOUT_MS", 20000, 1000, 120000),
    maxResponseBytes: int("MAX_RESPONSE_BYTES", 100000, 1000, 2000000),
    rateLimit: int("RATE_LIMIT_PER_MINUTE", 120, 1, 100000),
    logLevel: /^debug$/i.test(String(env.LOG_LEVEL ?? "")) ? "debug" : "info",
    mode: "demo"
  };

  if (!cfg.allowNoAuth) {
    if (!cfg.tokens.length) errors.push("CONNECTOR_TOKEN is required (a long random string). Use ALLOW_NO_AUTH=true only for local testing.");
    if (cfg.tokens.some(t => t.length < 24)) errors.push("CONNECTOR_TOKEN must be at least 24 characters long.");
  }

  if (!TCHAR.test(cfg.authHeader)) errors.push("APP_AUTH_HEADER isn't a valid header name.");
  if (/[\r\n]/.test(cfg.authValue)) errors.push("APP_AUTH_VALUE can't contain line breaks.");

  if (env.APP_HEADERS_JSON && String(env.APP_HEADERS_JSON).trim()) {
    try {
      const h = JSON.parse(env.APP_HEADERS_JSON);
      if (!h || typeof h !== "object" || Array.isArray(h)) throw new Error("not an object");
      for (const [k, v] of Object.entries(h)) {
        if (!TCHAR.test(k) || typeof v !== "string" || /[\r\n]/.test(v)) throw new Error("bad header " + k);
        cfg.extraHeaders[k] = v;
      }
    } catch {
      errors.push('APP_HEADERS_JSON must be a JSON object of header names and text values, like {"X-Tenant":"abc"}.');
    }
  }

  if (cfg.baseUrl) {
    let u = null;
    try { u = new URL(cfg.baseUrl); } catch { errors.push("APP_BASE_URL isn't a valid URL."); }
    if (u) {
      if (u.protocol !== "https:" && !(u.protocol === "http:" && cfg.allowHttp)) errors.push("APP_BASE_URL must start with https:// (set ALLOW_HTTP=true only for local testing).");
      if (u.username || u.password) errors.push("APP_BASE_URL can't contain a user name or password. Use APP_AUTH_VALUE instead.");
      if (u.search || u.hash) errors.push("APP_BASE_URL can't contain ? or #. Put only the scheme, host and base path, like https://api.example.com/v1");
    }
  }

  if (cfg.actionsJson && cfg.openapiUrl) errors.push("Set either ACTIONS_JSON or OPENAPI_URL, not both.");
  if (bool(env.DEMO_MODE)) cfg.mode = "demo";
  else if (cfg.actionsJson) cfg.mode = "actions";
  else if (cfg.openapiUrl) cfg.mode = "openapi";
  else if (cfg.baseUrl) errors.push("APP_BASE_URL is set, but nothing says what the connector may do. Set OPENAPI_URL or ACTIONS_JSON.");
  if ((cfg.mode === "actions" || cfg.mode === "openapi") && !cfg.baseUrl) errors.push("APP_BASE_URL is required with " + (cfg.mode === "actions" ? "ACTIONS_JSON." : "OPENAPI_URL."));

  return { cfg, errors };
}
