// Loads the action catalog once for the configured mode and keeps it.
// For OPENAPI_URL, a failed download is retried on a later request (after 30 s).
import { Catalog, applyReadOverrides, parseActionsConfig } from "./actions.js";
import { loadOpenApi } from "./openapi.js";
import { createDemo } from "./demo.js";

export function catalogSource(cfg, deps = {}) {
  let current = null, error = null, loading = null, failedAt = 0;

  async function load() {
    if (cfg.mode === "demo") {
      const d = createDemo();
      return new Catalog({ app: { ...d.app, name: cfg.appName || d.app.name }, actions: d.actions, mode: "demo" });
    }
    if (cfg.mode === "actions") {
      const r = parseActionsConfig(cfg.actionsJson, cfg);
      applyReadOverrides(r.actions, cfg.readActions);
      return new Catalog({ app: r.app, actions: r.actions, mode: "actions" });
    }
    const r = await loadOpenApi(cfg, deps);
    applyReadOverrides(r.actions, cfg.readActions);
    return new Catalog({ app: r.app, actions: r.actions, mode: "openapi", warnings: r.skipped });
  }

  return {
    get() {
      if (current) return Promise.resolve(current);
      if (loading) return loading;
      if (error && Date.now() - failedAt < 30_000) return Promise.reject(error);
      loading = load().then(
        c => { current = c; error = null; return c; },
        e => { error = e; failedAt = Date.now(); throw e; }
      ).finally(() => { loading = null; });
      return loading;
    },
    peek: () => current
  };
}
