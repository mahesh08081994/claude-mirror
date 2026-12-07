// The built-in demo: a small to-do list kept in memory, so you can try the
// connector end to end before pointing it at your app. It resets whenever the
// container restarts (Container Apps stops it when idle).

const STATUSES = ["todo", "doing", "done"];

function day(offset) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

export function createDemo() {
  const tasks = new Map();
  let next = 106;
  const seed = [
    ["T-101", "Renew the TLS certificate for the API gateway", "doing", "The current certificate expires soon.", day(10)],
    ["T-102", "Review last month's Azure cost report", "todo", "Look for idle resources and oversized SKUs.", day(4)],
    ["T-103", "Rotate storage account access keys", "todo", "Update the apps that use the keys after rotating.", null],
    ["T-104", "Patch container base images", "done", "Rebuilt the images on the current Node LTS.", null],
    ["T-105", "Update the incident runbook", "todo", "Add the new escalation contacts.", day(21)]
  ];
  const now = new Date().toISOString();
  for (const [id, title, status, notes, due] of seed) tasks.set(id, { id, title, status, notes, due, updated_at: now });

  const ok = (data, status = 200) => ({ ok: true, status, data });
  const notFound = id => ({ ok: false, status: 404, data: { error: `No task with id "${id}".` } });

  const actions = [
    {
      name: "list_tasks", kind: "read",
      description: "List tasks, optionally filtered by status or by words in the title or notes.",
      inputSchema: { type: "object", properties: {
        status: { type: "string", enum: STATUSES, description: "Only tasks with this status." },
        q: { type: "string", maxLength: 100, description: "Words to look for in the title or notes." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 }
      }, additionalProperties: false },
      run: ({ status, q, limit = 20 }) => {
        const words = String(q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
        const list = [...tasks.values()].filter(t => (!status || t.status === status) && words.every(w => (t.title + " " + (t.notes || "")).toLowerCase().includes(w)));
        return ok({ count: list.length, tasks: list.slice(0, limit) });
      }
    },
    {
      name: "get_task", kind: "read",
      description: "Get one task by its id, like T-101.",
      inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 20 } }, required: ["id"], additionalProperties: false },
      run: ({ id }) => tasks.has(id) ? ok(tasks.get(id)) : notFound(id)
    },
    {
      name: "create_task", kind: "write",
      description: "Create a task. It starts with status todo.",
      inputSchema: { type: "object", properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        notes: { type: "string", maxLength: 2000 },
        due: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Due date as YYYY-MM-DD." }
      }, required: ["title"], additionalProperties: false },
      run: ({ title, notes = "", due = null }) => {
        if (tasks.size >= 200) return { ok: false, status: 409, data: { error: "The demo holds at most 200 tasks." } };
        const t = { id: `T-${next++}`, title, status: "todo", notes, due, updated_at: new Date().toISOString() };
        tasks.set(t.id, t);
        return ok({ created: t }, 201);
      }
    },
    {
      name: "update_task", kind: "write",
      description: "Change a task's status, title, notes or due date.",
      inputSchema: { type: "object", properties: {
        id: { type: "string", maxLength: 20 },
        status: { type: "string", enum: STATUSES },
        title: { type: "string", minLength: 1, maxLength: 200 },
        notes: { type: "string", maxLength: 2000 },
        due: { type: ["string", "null"], pattern: "^\\d{4}-\\d{2}-\\d{2}$" }
      }, required: ["id"], additionalProperties: false },
      run: ({ id, ...changes }) => {
        const t = tasks.get(id);
        if (!t) return notFound(id);
        Object.assign(t, changes, { updated_at: new Date().toISOString() });
        return ok({ updated: t });
      }
    }
  ].map(a => ({ ...a, method: "DEMO", path: "", pathParams: [], queryParams: [], bodyParam: null, bodyProps: [], origin: "demo" }));

  return {
    app: { name: "Demo Tasks", description: "A sample to-do list kept in memory by the connector. It resets when the connector restarts." },
    actions
  };
}
