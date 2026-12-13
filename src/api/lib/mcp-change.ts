// ---------------------------------------------------------------------------
// mcp-change.ts — AI Connector round 5 (owner 2026-12-13): every write route
// in the ERP usable through the connector, as the signed-in employee with
// exactly their permissions, only after they confirm, logged under their own
// account.
//
//   catalog   src/api/lib/mcp-write-catalog.json, generated from the source by
//             scripts/gen-mcp-write-catalog.mjs (+ mcp-write-overrides.json):
//             method, path, module, permission, body keys, the GET that shows
//             the record, tier (normal / high / never).
//   switches  main "Allow AI actions" → the module's switch → (high tier) the
//             module's HIGH switch. All default OFF.
//   propose   propose_change {method, path, body} or a named wrapper
//             (mcp-change-wrappers.ts) builds a ChangePayload: the request(s),
//             and per document the fields it changes with their value NOW
//             (read as the person — a record they cannot read cannot be
//             changed). Nothing is written.
//   confirm   confirm_action: switches again → the record unchanged since the
//             proposal → each request through the body fence → ONE armed
//             in-process call per request, as the person (the route checks its
//             own permission again) → read again → one audit row per document:
//             who, before, after, via ai-connector, confirmationId.
//   high      the first confirm_action only answers with a second code; the
//             write runs on a second confirm_action carrying it.
//
// Pure where it can be; I/O through ChangeDeps (tests/mcp-change.test.mjs).
// ---------------------------------------------------------------------------
import catalog from "./mcp-write-catalog.json" with { type: "json" };

type Db = D1Database;
type Obj = Record<string, unknown>;

export type Tier = "normal" | "high" | "never";
export type CatalogRoute = {
  method: string;
  path: string;
  module: string;
  file: string;
  permissions: string[];
  bodyKeys: string[];
  readsBody: boolean;
  bodyPassedOn: boolean;
  beforePath: string | null;
  audit: string;
  tier: Tier;
  reason: string;
};

export const CATALOG: readonly CatalogRoute[] = (catalog as unknown as { routes: CatalogRoute[] }).routes;
export const CATALOG_TOTALS = (catalog as unknown as { totals: Record<string, number> }).totals;

const SEG = "[A-Za-z0-9._~-]{1,120}";
/** "/api/x/:id/:act{cancel|start|end}" → a regex with one group per param. */
export function routeRegex(pattern: string): { re: RegExp; names: string[] } {
  const names: string[] = [];
  const src = pattern
    .split("/")
    .map((seg) => {
      const m = /^:(\w+)(?:\{([^}]+)\})?$/.exec(seg);
      if (!m) return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      names.push(m[1]);
      return m[2] ? `(${m[2]})` : `(${SEG})`;
    })
    .join("/");
  return { re: new RegExp(`^${src}$`), names };
}

const COMPILED = CATALOG.map((r) => ({ r, ...routeRegex(r.path), literals: r.path.split("/").filter((x) => x && !x.startsWith(":")).length }));

/** The catalogued route a concrete method + path hits (the most literal match wins, like Hono's static-before-param order). */
export function matchRoute(method: string, rawPath: string): { route: CatalogRoute; params: Record<string, string> } | null {
  const path = rawPath.split("?")[0].replace(/\/+$/, "") || "/";
  const m = method.toUpperCase();
  let best: { route: CatalogRoute; params: Record<string, string>; literals: number } | null = null;
  for (const c of COMPILED) {
    if (c.r.method !== m) continue;
    const hit = c.re.exec(path);
    if (!hit) continue;
    if (best && best.literals >= c.literals) continue;
    best = { route: c.r, params: Object.fromEntries(c.names.map((n, i) => [n, hit[i + 1]])), literals: c.literals };
  }
  return best ? { route: best.route, params: best.params } : null;
}

/** A catalogued, non-never route — what the write fence (mcp-inner.ts) may arm. */
export function isCatalogWrite(method: string, path: string): boolean {
  const hit = matchRoute(method, path);
  return !!hit && hit.route.tier !== "never";
}

/** Modules the admin page lists: every module with at least one callable route. */
export function catalogModules(): { module: string; normal: number; high: number }[] {
  const by = new Map<string, { normal: number; high: number }>();
  for (const r of CATALOG) {
    if (r.tier === "never") continue;
    const e = by.get(r.module) ?? { normal: 0, high: 0 };
    e[r.tier] += 1;
    by.set(r.module, e);
  }
  return [...by.entries()].map(([module, n]) => ({ module, ...n })).sort((a, b) => (a.module < b.module ? -1 : 1));
}

// ── switches: one per module + one HIGH per module, all default OFF ─────────

export const moduleSwitchKey = (module: string, high: boolean): string => `mcp_module${high ? "_high" : ""}_${module}`;

async function readSwitch(db: Db, key: string): Promise<boolean> {
  try {
    const r = await db.prepare("SELECT value FROM kv_config WHERE key = ?").bind(key).first<Record<string, unknown>>();
    if (!r) return false;
    return (JSON.parse(String(r.value ?? "")) as { enabled?: unknown })?.enabled === true;
  } catch {
    return false;
  }
}

export async function setModuleSwitch(db: Db, module: string, high: boolean, enabled: boolean, by: string): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO kv_config (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(moduleSwitchKey(module, high), JSON.stringify({ enabled, by, at: now }), now)
    .run();
}

/** Every module's two switches (admin page, tools/list, whoami). */
export async function moduleSwitches(db: Db): Promise<Record<string, { on: boolean; high: boolean }>> {
  const mods = catalogModules().map((m) => m.module);
  const keys = mods.flatMap((m) => [moduleSwitchKey(m, false), moduleSwitchKey(m, true)]);
  const on = new Set<string>();
  try {
    const ph = keys.map(() => "?").join(",");
    const res = await db.prepare(`SELECT key, value FROM kv_config WHERE key IN (${ph})`).bind(...keys).all<Record<string, unknown>>();
    for (const r of res.results ?? []) {
      try {
        if ((JSON.parse(String(r.value ?? "")) as { enabled?: unknown })?.enabled === true) on.add(String(r.key));
      } catch {
        /* a broken value is off */
      }
    }
  } catch {
    for (const k of keys) if (await readSwitch(db, k)) on.add(k);
  }
  return Object.fromEntries(mods.map((m) => [m, { on: on.has(moduleSwitchKey(m, false)), high: on.has(moduleSwitchKey(m, true)) }]));
}

export const MODULE_OFF = (module: string) => `AI changes in "${module}" are switched off by your admin.`;
export const MODULE_HIGH_OFF = (module: string) => `High-risk AI changes in "${module}" (delete, cancel, money, salary, access, mass changes) are switched off by your admin.`;

/** null = this module + tier may run now (the main switch is checked by the caller, kindAllowed). */
export async function moduleAllowed(db: Db, module: string, tier: Tier): Promise<string | null> {
  if (tier === "never") return "The AI connector can never do this.";
  if (!(await readSwitch(db, moduleSwitchKey(module, false)))) return MODULE_OFF(module);
  if (tier === "high" && !(await readSwitch(db, moduleSwitchKey(module, true)))) return MODULE_HIGH_OFF(module);
  return null;
}

// ── reading values out of a GET reply ───────────────────────────────────────

const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

/** `jobCards[id=jc-1].dueDate` (relative to the document, docOf) — dots, and `name[key=value]` to pick one element of an array. */
export function getPath(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const part of path.split(".")) {
    if (cur === undefined || cur === null) return undefined;
    const m = /^(\w*)\[(\w+)=([^\]]*)\]$/.exec(part);
    if (m) {
      const list = m[1] ? obj(cur)[m[1]] : cur;
      cur = Array.isArray(list) ? list.find((x) => s(obj(x)[m[2]]) === m[3]) : undefined;
    } else {
      cur = Array.isArray(cur) && /^\d+$/.test(part) ? cur[Number(part)] : obj(cur)[part];
    }
  }
  return cur;
}

/** The document object in a GET reply ({success, data} or the bare object). */
export function docOf(body: unknown): Obj {
  const b = obj(body);
  return b.data !== undefined && (b.success !== undefined || Object.keys(b).length <= 4) && !Array.isArray(b.data) ? obj(b.data) : b;
}

/** "RM 1,234.50" for a *Sen field, the value otherwise; "(empty)" for nothing. */
export function show(field: string, v: unknown): string {
  if (v === undefined) return "(not shown to you)";
  if (v === null || v === "") return "(empty)";
  if (/Sen$/.test(field) && typeof v === "number") return `RM ${(v / 100).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (typeof v === "object") {
    const t = JSON.stringify(v);
    return t.length > 160 ? `${t.slice(0, 157)}...` : t;
  }
  const t = String(v);
  return t.length > 200 ? `${t.slice(0, 197)}...` : t;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null) || (s(a) === s(b) && typeof a !== "object" && typeof b !== "object");

// ── the payload a proposal stores ───────────────────────────────────────────

export type ChangeRequest = {
  method: string;
  path: string;
  body: Obj | null;
  /** Body keys a named wrapper sends that the scanner could not see (the route passes its body to a helper). Server-built, never from the AI. */
  extraKeys?: string[];
};
export type DocField = { label: string; get: string; intended: unknown; before: unknown };
export type DocWatch = {
  resource: string;
  id: string;
  number: string;
  /** GET that shows the document ("" = none); `{id}` is filled from the create reply. */
  readPath: string;
  fields: DocField[];
  /** For a create: which request makes it, and where its id / number are in the reply. */
  createdBy?: { request: number; idAt: string; numberAt: string; readPath: string };
};
export type ChangePayload = {
  name: string;
  module: string;
  tier: Tier;
  requests: ChangeRequest[];
  docs: DocWatch[];
  title: string;
  /** Extra outcome lines (e.g. which production orders the ERP re-dates). */
  notes?: string[];
};

/** Keys never accepted from the AI on any route: identity / tenant / actor fields the session decides. */
export const BLOCKED_KEYS = new Set(["orgId", "org_id", "tenantId", "tenant_id", "createdBy", "created_by", "updatedBy", "updated_by", "approvedBy", "actorUserId", "actorUserName", "changedBy", "userId", "user_id", "force", "overrideToken", "skipChecks", "skipValidation", "_method"]);

/** The write fence for one request: a catalogued, non-never route; a plain-object body with only keys that route reads. */
export function changeRequestAllowed(req: ChangeRequest): { ok: true; route: CatalogRoute } | { ok: false; error: string } {
  const hit = matchRoute(req.method, req.path);
  if (!hit) return { ok: false, error: `${req.method} ${req.path} is not a write route of this ERP.` };
  const r = hit.route;
  if (r.tier === "never") return { ok: false, error: `The AI connector can never call ${r.method} ${r.path}: ${r.reason}.` };
  if (req.body === null) return { ok: true, route: r };
  if (typeof req.body !== "object" || Array.isArray(req.body)) return { ok: false, error: "The body must be a JSON object." };
  const allowed = new Set([...r.bodyKeys, ...(req.extraKeys ?? [])]);
  for (const k of Object.keys(req.body)) {
    if (BLOCKED_KEYS.has(k)) return { ok: false, error: `"${k}" is set by the ERP from who is signed in — it cannot be sent.` };
    if (!allowed.has(k)) {
      const known = [...allowed].filter((x) => !BLOCKED_KEYS.has(x));
      return { ok: false, error: `${r.method} ${r.path} does not take "${k}".${known.length ? ` It takes: ${known.slice(0, 40).join(", ")}.` : " Its fields could not be read from the code, so it can only be used through a named tool."}` };
    }
  }
  return { ok: true, route: r };
}

/** The summary lines: one per field, before -> after. */
export function changeLines(p: ChangePayload): string[] {
  const out: string[] = [];
  for (const d of p.docs) {
    const head = d.createdBy ? `New ${d.resource.replace(/-/g, " ").replace(/s$/, "")}` : `${d.number || d.id}`;
    if (!d.fields.length) {
      out.push(`${head}`);
      continue;
    }
    for (const f of d.fields) out.push(`${head} · ${f.label}: ${show(f.label, f.before)} -> ${show(f.label, f.intended)}`);
  }
  return out;
}

export function changeSummary(p: ChangePayload, warnings: string[] = []): string {
  const risk = p.tier === "high" ? "HIGH-RISK change — it needs a second confirmation.\n" : "";
  const calls = p.requests.map((r) => `${r.method} ${r.path}`).join(", ");
  return (
    `${risk}${p.title}\n` +
    changeLines(p).map((l) => `- ${l}`).join("\n") +
    (p.notes?.length ? `\n${p.notes.map((n) => `Note: ${n}`).join("\n")}` : "") +
    (warnings.length ? `\n${warnings.map((w) => `Warning: ${w}`).join("\n")}` : "") +
    `\nIt runs as you (${calls}); the ERP checks your permission again and logs it under your name, via the AI connector.`
  );
}

// ── I/O ─────────────────────────────────────────────────────────────────────

export type Reply = { status: number; body: unknown };
export type AuditEntry = { resource: string; resourceId: string; action: string; before: Obj; after: Obj };
export type ChangeDeps = {
  db: Db;
  /** A GET as the person (module gate, redaction, the route's own scope). */
  read: (path: string, query?: Obj) => Promise<Reply>;
  /** One armed in-process write as the person. */
  write: (actionId: string, req: { method: string; path: string; body: unknown }) => Promise<Reply>;
  can: (resource: string, action: string) => Promise<boolean>;
  role: string;
  audit: (e: AuditEntry) => Promise<void>;
};

/** "sales-orders:update", "a:b|c:d" (any of), "gate:requireSuperAdmin" (the route decides) → the first one the person lacks. */
export async function missingRoutePermission(deps: Pick<ChangeDeps, "can" | "role">, route: CatalogRoute): Promise<string | null> {
  for (const p of route.permissions) {
    if (p.startsWith("gate:")) {
      if (p === "gate:requireSuperAdmin" && deps.role !== "SUPER_ADMIN") return "Super Admin";
      continue;
    }
    const any = p.split("|");
    let ok = false;
    for (const one of any) {
      const [r, a] = one.split(":");
      if (r && a && (await deps.can(r, a))) {
        ok = true;
        break;
      }
    }
    if (!ok) return any.join(" or ");
  }
  return null;
}

/** Read a document's fields NOW, as the person. */
async function readFields(deps: ChangeDeps, d: DocWatch): Promise<{ ok: true; values: unknown[] } | { ok: false; status: number; error: string }> {
  if (!d.readPath || !d.id) return { ok: true, values: d.fields.map(() => undefined) };
  const r = await deps.read(d.readPath);
  if (r.status !== 200) return { ok: false, status: r.status, error: r.status === 403 ? "you cannot read it" : r.status === 404 ? "it was not found" : `HTTP ${r.status}` };
  const doc = docOf(r.body);
  return { ok: true, values: d.fields.map((f) => getPath(doc, f.get)) };
}

/** propose: fill every field's value NOW (the person must be able to read the record — the scope check). */
export async function readBefore(deps: ChangeDeps, p: ChangePayload): Promise<string | null> {
  for (const d of p.docs) {
    if (d.createdBy || !d.readPath) continue;
    const r = await readFields(deps, d);
    if (!r.ok) return `${d.number || d.id}: ${r.error}.`;
    d.fields.forEach((f, i) => {
      f.before = r.values[i];
    });
  }
  return null;
}

/**
 * Generic propose_change: one catalogued route, the body as given, the
 * document it changes read as the person, every body key shown before -> after.
 */
export async function buildGenericChange(deps: ChangeDeps, args: Obj): Promise<{ ok: true; payload: ChangePayload; warnings: string[] } | { ok: false; error: string; status: number }> {
  const method = s(args.method).toUpperCase();
  let path = s(args.path).trim();
  try {
    if (/^https?:\/\//i.test(path)) path = new URL(path).pathname;
  } catch {
    /* keep as given */
  }
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return { ok: false, status: 400, error: "method must be POST, PUT, PATCH or DELETE (use erp_get to read)." };
  if (!path.startsWith("/api/")) return { ok: false, status: 400, error: "path must be an ERP API path, e.g. /api/sales-orders/so-123/dates." };
  const body = args.body === undefined || args.body === null ? (method === "DELETE" ? null : {}) : args.body;
  if (body !== null && (typeof body !== "object" || Array.isArray(body))) return { ok: false, status: 400, error: "body must be a JSON object." };
  const req: ChangeRequest = { method, path: path.split("?")[0], body: body as Obj | null };
  const hit = matchRoute(method, req.path);
  if (!hit) return { ok: false, status: 404, error: `${method} ${req.path} is not a write route of this ERP. Use list_endpoints / how_to to find the right one.` };
  const route = hit.route;
  if (route.tier === "never") return { ok: false, status: 403, error: `The AI connector can never do this: ${route.reason}.` };
  const id = Object.values(hit.params)[0] ?? "";
  const readPath = route.beforePath ? fillPath(route.beforePath, hit.params) : "";
  const warnings: string[] = [];
  if (readPath && body && !route.bodyKeys.length && (method === "PUT" || method === "PATCH")) {
    // The scanner could not see the keys (the route hands its body to a helper): the record's own fields are the keys it can take.
    const cur = await deps.read(readPath);
    if (cur.status === 200) req.extraKeys = Object.keys(docOf(cur.body)).filter((k) => !BLOCKED_KEYS.has(k) && k !== "id");
  }
  const fence = changeRequestAllowed(req);
  if (!fence.ok) return { ok: false, status: 400, error: fence.error };
  const doc: DocWatch = {
    resource: route.module,
    id,
    number: id,
    readPath,
    fields:
      method === "DELETE"
        ? [{ label: "record", get: "id", intended: "(deleted)", before: undefined }]
        : Object.entries(body ?? {}).map(([k, v]) => ({ label: k, get: k, intended: v, before: undefined })),
  };
  if (method === "POST" && !route.path.includes(":")) {
    doc.createdBy = { request: 0, idAt: "id", numberAt: "id", readPath: "" };
  }
  if (!readPath && method !== "POST") warnings.push("This route has no read-back in the ERP, so the value before the change cannot be shown.");
  const payload: ChangePayload = {
    name: "propose_change",
    module: route.module,
    tier: route.tier,
    requests: [req],
    docs: [doc],
    title: `${method === "DELETE" ? "Delete" : method === "POST" && doc.createdBy ? "Create" : "Change"} in ${route.module}: ${method} ${req.path}${route.tier === "high" ? ` (${route.reason})` : ""}.`,
  };
  return { ok: true, payload, warnings };
}

export function fillPath(pattern: string, params: Record<string, string>): string {
  return pattern.replace(/:(\w+)(\{[^}]+\})?/g, (_m, n: string) => params[n] ?? "");
}

/** The number a document is known by, from its GET reply. */
export function numberOf(body: unknown): string {
  const d = docOf(body);
  for (const k of ["companySOId", "doNo", "poNo", "caseNo", "grnNo", "invoiceNo", "code", "number", "name"]) if (s(d[k])) return s(d[k]);
  return s(d.id);
}

export type ChangeOutcome = { ok: boolean; status: number; text: string };

/**
 * confirm for kind "change": the module switches again → the record unchanged
 * since the proposal → for each request: the fence + the person's permission →
 * one armed write → read again → one audit row per document.
 */
export async function runChange(deps: ChangeDeps, cid: string, payload: ChangePayload): Promise<ChangeOutcome> {
  const off = await moduleAllowed(deps.db, payload.module, payload.tier);
  if (off) return { ok: false, status: 403, text: off };

  for (const d of payload.docs) {
    if (d.createdBy || !d.readPath || !d.id) continue;
    const r = await readFields(deps, d);
    if (!r.ok) return { ok: false, status: r.status, text: `Not done — ${d.number || d.id} could not be read now (${r.error}).` };
    const moved = d.fields.filter((f, i) => f.before !== undefined && !same(r.values[i], f.before));
    if (moved.length) {
      return { ok: false, status: 409, text: `Not done — ${d.number || d.id} was changed after you saw it (${moved.map((f) => `${f.label}: was ${show(f.label, f.before)}, now ${show(f.label, r.values[d.fields.indexOf(f)])}`).join("; ")}). Propose it again.` };
    }
  }

  const done: { req: ChangeRequest; reply: Reply }[] = [];
  for (let i = 0; i < payload.requests.length; i++) {
    const req = payload.requests[i];
    const fence = changeRequestAllowed(req);
    if (!fence.ok) return finish(deps, cid, payload, done, { ok: false, status: 400, text: `Not done — blocked by the AI connector's write fence: ${fence.error}` });
    const lacks = await missingRoutePermission(deps, fence.route);
    if (lacks) return finish(deps, cid, payload, done, { ok: false, status: 403, text: `Not done — the ERP requires the ${lacks} permission for ${req.method} ${req.path}.` });
    let reply: Reply;
    try {
      reply = await deps.write(i === 0 ? cid : `${cid}.${i}`, { method: req.method, path: req.path, body: req.body ?? undefined });
    } catch (e) {
      reply = { status: 502, body: { error: e instanceof Error ? e.message : String(e) } };
    }
    if (reply.status < 200 || reply.status >= 300) {
      const b = obj(reply.body);
      const why = reply.status === 403 ? `the ERP refused it${b.missingPermission ? ` — you don't have the ${s(b.missingPermission)} permission` : s(b.error) && s(b.error) !== "Forbidden" ? ` — ${s(b.error)}` : ""}` : `the ERP answered: ${s(b.error) || s(b.message) || `HTTP ${reply.status}`}`;
      return finish(deps, cid, payload, done, { ok: false, status: reply.status, text: `${done.length ? `Stopped at step ${i + 1} of ${payload.requests.length}` : "Not done"} — ${why}.` });
    }
    done.push({ req, reply });
  }
  return finish(deps, cid, payload, done, { ok: true, status: 200, text: "" });
}

/** Read every touched document again, write its audit row, and say what the ERP now holds. */
async function finish(deps: ChangeDeps, cid: string, p: ChangePayload, done: { req: ChangeRequest; reply: Reply }[], o: ChangeOutcome): Promise<ChangeOutcome> {
  if (!done.length) return o;
  const lines: string[] = [];
  for (const d of p.docs) {
    if (d.createdBy) {
      const made = done[d.createdBy.request];
      if (!made) continue;
      d.id = s(getPath(docOf(made.reply.body), d.createdBy.idAt));
      d.number = s(getPath(docOf(made.reply.body), d.createdBy.numberAt)) || d.id;
      d.readPath = d.id && d.createdBy.readPath ? d.createdBy.readPath.replace("{id}", d.id) : "";
    }
    const after = d.readPath && d.id ? await readFields(deps, d) : null;
    const before: Obj = {};
    const now: Obj = {};
    d.fields.forEach((f, i) => {
      before[f.label] = d.createdBy ? null : f.before === undefined ? null : f.before;
      const v = after && after.ok ? after.values[i] : undefined;
      now[f.label] = v === undefined ? f.intended : v;
      if (after && after.ok && v !== undefined && !same(v, f.intended) && f.intended !== "(deleted)") lines.push(`${d.number || d.id} · ${f.label}: the ERP now holds ${show(f.label, v)} (you asked for ${show(f.label, f.intended)}).`);
    });
    await deps
      .audit({
        resource: d.resource,
        resourceId: d.id || d.number || "(unknown)",
        action: d.createdBy ? "create" : p.requests.some((r) => r.method === "DELETE") ? "delete" : "update",
        before,
        after: { ...now, via: "ai-connector", confirmationId: cid, tool: p.name, calls: done.map((x) => `${x.req.method} ${x.req.path}`) },
      })
      .catch(() => undefined);
  }
  if (!o.ok) return { ...o, text: `${o.text} Done before it stopped: ${done.map((x) => `${x.req.method} ${x.req.path}`).join(", ")}.` };
  const made = p.docs.filter((d) => d.createdBy && d.id).map((d) => `${d.number || d.id}`);
  const text =
    `Done: ${p.title.replace(/\.$/, "")}.` +
    (made.length ? ` Created ${made.join(", ")}.` : "") +
    (lines.length ? `\n${lines.join("\n")}` : "") +
    (p.notes?.length ? `\n${p.notes.join("\n")}` : "") +
    "\nLogged in the change history under your name, via the AI connector.";
  return { ok: true, status: 200, text };
}
