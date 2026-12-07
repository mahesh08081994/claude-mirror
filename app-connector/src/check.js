// Checks connector settings without starting the server, and lists the actions
// Claude would get. Examples:
//   npm run check                                    (uses the same environment variables as the server)
//   npm run check -- --actions config/actions.json
//   npm run check -- --openapi https://api.example.com/openapi.json
import { readFileSync } from "node:fs";
import { loadConfig } from "./config.js";
import { catalogSource } from "./catalog.js";

const argv = process.argv.slice(2);
const env = { ...process.env, ALLOW_NO_AUTH: "true" }; // the token isn't needed for a check
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--actions" && argv[i + 1]) {
    try { env.ACTIONS_JSON = readFileSync(argv[++i], "utf8"); } catch { console.error(`Can't read ${argv[i]}`); process.exit(2); }
    delete env.OPENAPI_URL;
  } else if (a === "--openapi" && argv[i + 1]) { env.OPENAPI_URL = argv[++i]; delete env.ACTIONS_JSON; }
  else if (a === "--help" || a === "-h") {
    console.log("Usage: npm run check -- [--actions FILE | --openapi URL_OR_FILE]\nOther settings come from environment variables (APP_BASE_URL, ALLOW_WRITES, ...).");
    process.exit(0);
  } else { console.error(`Unknown option: ${a}. Try --help.`); process.exit(2); }
}
let placeholder = false;
if ((env.ACTIONS_JSON || env.OPENAPI_URL) && !env.APP_BASE_URL) { env.APP_BASE_URL = "https://your-app.example"; placeholder = true; }

const { cfg, errors } = loadConfig(env);
if (errors.length) {
  console.error("Problems with the settings:");
  for (const e of errors) console.error("  - " + e);
  process.exit(1);
}
try {
  const c = await catalogSource(cfg).get();
  console.log(`App:      ${c.app.name}${c.app.description ? " - " + c.app.description : ""}`);
  console.log(`Source:   ${{ demo: "built-in demo", actions: "ACTIONS_JSON", openapi: "OpenAPI document" }[cfg.mode]}`);
  console.log(`Changes:  ${cfg.allowWrites ? "allowed (ALLOW_WRITES=true)" : "turned off (write actions are hidden from Claude)"}`);
  if (placeholder) console.log("Note:     APP_BASE_URL isn't set, so a placeholder was used for this check.");
  console.log(`\nActions (${c.actions.length}):`);
  const w = Math.min(40, Math.max(...c.actions.map(a => a.name.length)));
  for (const a of c.actions) {
    const route = a.method === "DEMO" ? "(demo)" : `${a.method} ${a.path}`;
    const off = a.kind === "write" && !cfg.allowWrites ? "  [off]" : "";
    console.log(`  ${a.kind.padEnd(5)}  ${a.name.padEnd(w)}  ${route}${off}`);
  }
  if (c.warnings.length) {
    console.log(`\nSkipped (${c.warnings.length}):`);
    for (const s of c.warnings.slice(0, 50)) console.log(`  ${s.operation}: ${s.reason}`);
  }
} catch (e) {
  console.error("Problems with the actions:");
  for (const p of e.problems || [e.message]) console.error("  - " + p);
  process.exit(1);
}
