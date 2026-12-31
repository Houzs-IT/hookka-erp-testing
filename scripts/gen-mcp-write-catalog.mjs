#!/usr/bin/env node
// ---------------------------------------------------------------------------
// gen-mcp-write-catalog.mjs — every write route (POST / PUT / PATCH / DELETE)
// the AI connector may call, generated from the source (owner 2026-12-13:
// "every write function usable through MCP, as the employee, with exactly
// their permissions").
//
// Reads the same mount table as gen-api-docs.mjs (src/api/worker.ts imports +
// app.route) and each route file's top-level handlers, and for every write
// records: method, full path, module, the permission(s) the handler checks,
// the body keys it reads, the GET that shows the record before the change, whether the
// route writes its own audit row, and a risk tier:
//   normal — one confirm, the module's switch
//   high   — delete / cancel / void / reverse, money, salary, users / roles /
//            access, mass send: a second confirm and the module's HIGH switch
//   never  — not callable by the AI at all (auth, the connector's own admin,
//            internal / public / worker-token routes, file uploads), with a reason
// Hand decisions live in src/api/lib/mcp-write-overrides.json (tier + reason
// per route); this script applies them last.
//
// Usage:  node scripts/gen-mcp-write-catalog.mjs          # writes the catalog
//         node scripts/gen-mcp-write-catalog.mjs --check  # exit 1 if stale
//         node scripts/gen-mcp-write-catalog.mjs --csv    # catalog as CSV on stdout
// ---------------------------------------------------------------------------
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER = join(ROOT, "src/api/worker.ts");
const ROUTES_DIR = join(ROOT, "src/api/routes");
const OUT = join(ROOT, "src/api/lib/mcp-write-catalog.json");
const OVERRIDES = join(ROOT, "src/api/lib/mcp-write-overrides.json");
const AUDIT_ROUTES = join(ROOT, "src/api/lib/entity-audit-routes.ts");

const worker = readFileSync(WORKER, "utf8").replace(/\r\n/g, "\n");
const authMw = readFileSync(join(ROOT, "src/api/lib/auth-middleware.ts"), "utf8").replace(/\r\n/g, "\n");

const imports = new Map();
for (const m of worker.matchAll(/^import\s+([^;]+?)\s+from\s+"\.\/routes\/([^"]+)"/gm)) {
  const clause = m[1].trim();
  const file = m[2];
  const named = clause.match(/\{([^}]*)\}/);
  if (named) {
    for (const part of named[1].split(",")) {
      const [orig, alias] = part.trim().split(/\s+as\s+/);
      if (orig) imports.set((alias ?? orig).trim(), { file, exportName: orig.trim() });
    }
  }
  const def = clause.replace(/\{[^}]*\}/, "").replace(/,/g, "").trim();
  if (def) imports.set(def, { file, exportName: "default" });
}

const lines = worker.split("\n");
const authLine = lines.findIndex((l) => /^app\.use\("\/api\/\*",\s*authMiddleware\)/.test(l));
const mounts = [];
lines.forEach((l, i) => {
  const m = l.match(/^app\.route\(\s*"([^"]+)"\s*,\s*(\w+)\s*\)/);
  if (!m) return;
  const imp = imports.get(m[2]) ?? null;
  mounts.push({ prefix: m[1], file: imp?.file ?? null, exportName: imp?.exportName ?? null, beforeGate: authLine >= 0 && i < authLine });
});

function resolveRouteFile(rel) {
  if (!rel) return null;
  for (const cand of [`${rel}.ts`, join(rel, "index.ts")]) {
    const p = join(ROUTES_DIR, cand);
    if (existsSync(p)) return p;
  }
  return null;
}

function localBindingFor(src, exportName) {
  if (!exportName || exportName === "default") {
    const d = src.match(/^export\s+default\s+(\w+)\s*;/m);
    return d ? d[1] : "app";
  }
  if (new RegExp(`^export\\s+const\\s+${exportName}\\b`, "m").test(src)) return exportName;
  for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(",")) {
      const [orig, alias] = part.trim().split(/\s+as\s+/);
      if ((alias ?? orig)?.trim() === exportName) return orig.trim();
    }
  }
  return exportName;
}

const stringList = (name) => {
  const m = authMw.match(new RegExp(`${name}\\s*=\\s*\\[([\\s\\S]*?)\\n\\];`));
  return m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : [];
};
const PUBLIC_PATHS = stringList("PUBLIC_PATHS");
const PUBLIC_PREFIXES = stringList("PUBLIC_PREFIXES");

const auditSrc = existsSync(AUDIT_ROUTES) ? readFileSync(AUDIT_ROUTES, "utf8") : "";
const WATCHED = [...auditSrc.matchAll(/app\.use\(\s*[`"]([^`"]+)[`"]\s*,\s*watchWrites\(\s*\[([^\]]*)\]/g)].map((m) => ({
  path: m[1],
  methods: [...m[2].matchAll(/"(\w+)"/g)].map((x) => x[1]),
}));
for (const m of auditSrc.matchAll(/for \(const p of \[([^\]]+)\]\) \{\s*\n\s*app\.use\(`([^`]+)`\s*,\s*watchWrites\(\[([^\]]*)\]/g)) {
  for (const p of [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1])) {
    WATCHED.push({ path: m[2].replace("${p}", p), methods: [...m[3].matchAll(/"(\w+)"/g)].map((x) => x[1]) });
  }
}

const join2 = (prefix, path) => {
  const p = (prefix.replace(/\/$/, "") + (path === "/" ? "" : path)).replace(/\/{2,}/g, "/");
  return p || "/";
};

/** The handler's own text: from its registration to the next top-level registration. */
function handlerTexts(src, binding) {
  const re = new RegExp(`^${binding}\\.(get|post|put|patch|delete|all)\\(\\s*"([^"]*)"`, "gm");
  const hits = [...src.matchAll(re)];
  return hits.map((m, i) => ({
    method: m[1].toUpperCase(),
    path: m[2],
    line: src.slice(0, m.index).split("\n").length,
    text: src.slice(m.index, i + 1 < hits.length ? hits[i + 1].index : src.length),
  }));
}

/** Permissions the handler checks itself ("res:act", "a:b|c:d" = any of; "gate:<helper>" = a role helper the route runs). */
function permissionsIn(text, consts) {
  const out = [];
  const val = (tok) => {
    const t = tok.trim();
    const q = t.match(/^"([^"]+)"$/);
    if (q) return q[1];
    return consts.get(t) ?? null;
  };
  for (const m of text.matchAll(/require(Any)?Permission\(\s*c\s*,\s*([^)]*)\)/g)) {
    const toks = m[2].split(",").map(val).filter(Boolean);
    if (m[1]) {
      const pairs = [];
      for (let i = 0; i + 1 < toks.length; i += 2) pairs.push(`${toks[i]}:${toks[i + 1]}`);
      if (pairs.length) out.push(pairs.join("|"));
    } else if (toks.length >= 2) out.push(`${toks[0]}:${toks[1]}`);
  }
  for (const m of text.matchAll(/\b(requireSuperAdmin|requireFinance|requireCostingRead|requireReadOrDashboardTab|requireRole|requireAdmin|requireHr\w*|requireOwner\w*)\(/g)) out.push(`gate:${m[1]}`);
  return [...new Set(out)];
}

/** Body keys the handler reads: `body.x`, `body["x"]`, destructuring of the parsed body. */
function bodyKeysIn(text) {
  const vars = new Set();
  for (const m of text.matchAll(/(?:const|let)\s+(\w+)\s*(?::[^=;]+)?=\s*\(?\s*(?:await\s+)?c\.req\s*\.json/g)) vars.add(m[1]);
  for (const m of text.matchAll(/(?:const|let)\s+(\w+)\s*(?::[^=;]+)?=\s*\(?\s*(?:await\s+)?(?:readJson|parseBody|safeJson)\(/g)) vars.add(m[1]);
  const keys = new Set();
  for (const v of vars) {
    for (const m of text.matchAll(new RegExp(`\\b${v}(?:\\?)?\\.(\\w+)`, "g"))) keys.add(m[1]);
    for (const m of text.matchAll(new RegExp(`\\b${v}\\[\\s*"(\\w+)"\\s*\\]`, "g"))) keys.add(m[1]);
    for (const m of text.matchAll(new RegExp(`const\\s*\\{([^}]*)\\}\\s*=\\s*${v}\\b`, "g"))) {
      for (const part of m[1].split(",")) {
        const k = part.trim().split(/[:=\s]/)[0].replace(/^\.\.\./, "");
        if (/^\w+$/.test(k)) keys.add(k);
      }
    }
  }
  for (const m of text.matchAll(/const\s*\{([^}]*)\}\s*(?::[^=;]+)?=\s*\(?\s*(?:await\s+)?c\.req\s*\.json/g)) {
    for (const part of m[1].split(",")) {
      const k = part.trim().split(/[:=\s]/)[0];
      if (/^\w+$/.test(k)) keys.add(k);
    }
  }
  const JS = new Set(["length", "map", "filter", "trim", "toString", "slice", "some", "every", "forEach", "includes", "find", "push", "join", "split", "toUpperCase", "toLowerCase", "valueOf", "hasOwnProperty"]);
  const readsWhole = vars.size > 0 && [...vars].some((v) => new RegExp(`\\(\\s*c\\s*,\\s*${v}\\s*[,)]|\\.\\.\\.${v}\\b`).test(text));
  const GATE = /^(require\w*|hasPermission|mayUse\w*|emitAudit|ensure\w*|getOrgId|orgOf|userOf|actorOf|json|text|resolveActor)$/;
  const handsContext = [...text.matchAll(/\b(\w+)\(\s*c\s*[,)]/g)].some((m) => !GATE.test(m[1]));
  return { keys: [...keys].filter((k) => !JS.has(k)).sort(), readsBody: vars.size > 0 || /c\.req\s*\.json/.test(text), passesBodyOn: readsWhole || (vars.size === 0 && handsContext) };
}

const segs = (p) => p.split("/").filter(Boolean);
const isParam = (s) => s.startsWith(":");

/** A GET that shows the document this write changes: the same path, else the nearest parent with the same params. */
function beforeReader(path, gets) {
  const s = segs(path);
  for (let n = s.length; n >= 2; n--) {
    const cand = "/" + s.slice(0, n).join("/");
    if (!isParam(s[n - 1])) continue;
    if (gets.has(cand)) return cand;
  }
  return null;
}

const MONEY = /^(workers|outsource-piece|kpi|cash-flow|fx|stock-value|stock-adjustments|price-history|employee-advances|customer-products|worker-penalties|drivers|three-pl|3pl|logistics-rates|payments?|receipts?|refunds?|invoices?|credit-notes?|debit-notes?|accounting|bank|banking|journal|gl|ledger|cost-ledger|payroll|payslips?|pay-rules|salary|salaries|commissions?|petty-cash|e-invoice|einvoice|trade-finance|supplier-payments|customer-payments|purchase-invoices|deposits?)$/;
const ACCESS = /^(users?|roles?|permissions?|user-permissions|role-permissions|rbac|access|auth|sessions?|api-keys|admin|impersonat\w*|org|orgs|org-chart|tenants?|settings)$/;
const HIGH_WORD = /(^|[-/])(delete|cancel|uncancel|void|unvoid|reverse|reversal|revert|rollback|reset|purge|remove|unpost|reopen|write-?off|refund|override|unlock|bulk|batch|mass|broadcast|notify-all|send-all|resend-all|import|regenerate|rebuild|backfill|recompute|recalc\w*|resync|sync|cascade|post|unpost|salary|pay)([-/]|$)/i;

// Routes that answer "retired" or only make sample data. Offering them only wastes the person's Yes.
const SAVES_NOTHING = new Set(["POST /api/fabrics", "PUT /api/fabrics/:id", "POST /api/payroll", "POST /api/accounting/aging", "POST /api/mail-center/test-inject"]);

function tierFor(entry, auth) {
  const s = segs(entry.path);
  const mod = s[1] ?? "";
  if (/^\/api\/(mcp|mcp-admin|mcp-proactive)(\/|$)/.test(entry.path)) return { tier: "never", reason: "the AI connector's own settings and sign-in — the AI may never change its own access" };
  if (/^\/api\/assistant\/actions\//.test(entry.path)) return { tier: "never", reason: "the Confirm button on an assistant card: only the person's own press in Hookka, never an AI" };
  if (/^\/api\/(worker|worker-auth)(\/|$)/.test(entry.path)) return { tier: "never", reason: "worker phone app (worker PIN token), not an office login" };
  if (/^\/api\/internal(\/|$)/.test(entry.path)) return { tier: "never", reason: "internal job (cron / service), not an employee action" };
  if (/^\/api\/auth(\/|$)/.test(entry.path) || /(password|2fa|totp|login|logout|impersonat)/i.test(entry.path) || /(^|\/|-)pin(\/|-|$)/i.test(entry.path)) return { tier: "never", reason: "sign-in, passwords and sessions" };
  if (entry.path === "/api/inventory/wip/reset") return { tier: "never", reason: "data import / repair script (bulk rewrites and deletes rows): run it in the ERP" };
  if (SAVES_NOTHING.has(`${entry.method} ${entry.path}`)) return { tier: "never", reason: "an old way that no longer saves anything, or a test: use the page in the ERP" };
  if (/^\/api\/import(\/|$)/.test(entry.path)) return { tier: "never", reason: "data import / repair script (bulk rewrites and deletes rows): run it in the ERP" };
  // User management is high (owner 2026-12-15: invite, create, edit, per-account permissions — the in-app Approve,
  // and never more access than the approving person holds: mcp-user-admin.ts). Role-level permissions stay never.
  if (/^\/api\/role-permissions(\/|$)/.test(entry.path)) return { tier: "never", reason: "who may do what (users, permissions): the AI connector never changes access" };
  if (auth !== "gated" || /^\/api\/(public|push|webhooks?)(\/|$)/.test(entry.path)) return { tier: "never", reason: "no-login / device / webhook route, not an employee action" };
  if (/(upload|photos?|attachments?|files?|images?|avatar|logo|signature)([-/]|$)/i.test(entry.path) && entry.method !== "DELETE") return { tier: "never", reason: "file upload: a binary file body, which the connector cannot carry (it sends JSON only); upload it in the ERP" };
  if (!entry.permissions.length) return { tier: "high", reason: "no permission check found in the route (any signed-in user can call it in the ERP)" };
  if (!entry.readsBody && !entry.bodyPassedOn && entry.method !== "DELETE" && entry.method !== "POST") return { tier: "high", reason: "no body; action route" };
  if (entry.method === "DELETE") return { tier: "high", reason: "delete" };
  if (MONEY.test(mod)) return { tier: "high", reason: "money / payroll" };
  if (ACCESS.test(mod)) return { tier: "high", reason: "users / roles / access / settings" };
  if (/salary|payslip|payroll|commission/i.test(entry.path)) return { tier: "high", reason: "salary / payroll" };
  const tail = s.slice(2).filter((x) => !isParam(x)).join("/");
  if (tail && HIGH_WORD.test(tail)) return { tier: "high", reason: `action: ${tail}` };
  return { tier: "normal", reason: "" };
}

function authTier(prefix, beforeGate, fullPath) {
  if (beforeGate) return "public";
  if (PUBLIC_PREFIXES.some((p) => (fullPath + "/").startsWith(p))) return "public";
  if (PUBLIC_PATHS.includes(fullPath)) return "public";
  return "gated";
}

const entries = [];
const allGets = new Set();
const perFile = [];
/** A route file's own handlers, then the sub-routers it mounts with `<binding>.route("<p>", <ident>)`. */
function collect(mt, file, depth) {
  const src = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  const binding = localBindingFor(src, mt.exportName);
  const consts = new Map([...src.matchAll(/^const\s+(\w+)\s*(?::[^=]+)?=\s*"([^"]+)"\s*;/gm)].map((m) => [m[1], m[2]]));
  const fileGate = [...src.matchAll(/^\w+\.use\(\s*"\*"[\s\S]{0,600}?\n\}\);/gm)].map((m) => permissionsIn(m[0], consts)).flat();
  const hs = handlerTexts(src, binding).map((h) => ({ ...h, consts, fileGate, file }));
  for (const h of hs) if (h.method === "GET") allGets.add(join2(mt.prefix, h.path));
  perFile.push({ mt, file, hs });
  if (depth > 3) return;
  const local = new Map();
  for (const m of src.matchAll(/^import\s+(\w+)\s+from\s+"(\.\/[^"]+)"/gm)) local.set(m[1], m[2]);
  for (const m of src.matchAll(new RegExp(`^${binding}\\.route\\(\\s*"([^"]+)"\\s*,\\s*(\\w+)\\s*\\)`, "gm"))) {
    const rel = local.get(m[2]);
    if (!rel) continue;
    const base = dirname(file);
    const sub = [`${join(base, rel)}.ts`, join(base, rel, "index.ts")].find((x) => existsSync(x));
    if (sub) collect({ ...mt, prefix: join2(mt.prefix, m[1]), exportName: "default" }, sub, depth + 1);
  }
}
for (const mt of mounts) {
  const file = resolveRouteFile(mt.file);
  if (file) collect(mt, file, 0);
}
{
  const direct = handlerTexts(worker, "app");
  perFile.push({ mt: { prefix: "", beforeGate: false }, file: WORKER, hs: direct });
}
// ── rows a handler deletes (owner 2026-12-15: no delete, ever) ──────────────
// A route with no delete word can still run DELETE FROM (import/dedupe-wip-items)
// or soft-delete (SET deleted_at / trashed). Scan the handler and the helpers
// it calls (same file + relative imports, 3 levels): any delete makes the route
// never, unless every table it deletes from it also inserts into — a
// whole-record edit that rewrites its own child lines — which stays callable
// at high tier, and mcp-change.ts refuses any call that would drop a line.
const DECL = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)|^(?:export\s+)?const\s+(\w+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*(?::[^=]+)?=>/gm;
const fnCache = new Map();
function functionsOf(file) {
  if (fnCache.has(file)) return fnCache.get(file);
  const out = { fns: new Map(), imports: new Map(), namespaces: new Map() };
  fnCache.set(file, out);
  if (!existsSync(file)) return out;
  const src = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  const starts = [...src.matchAll(DECL)].map((m) => ({ name: m[1] ?? m[2], at: m.index }));
  const tops = [...src.matchAll(/^(?:export |function |async |const |let |type |interface |class |app\.|\w+\.(?:get|post|put|patch|delete|use|route)\()/gm)].map((m) => m.index);
  for (const st of starts) {
    const end = tops.find((t) => t > st.at) ?? src.length;
    out.fns.set(st.name, src.slice(st.at, end));
  }
  for (const m of src.matchAll(/^import\s+(?:type\s+)?([^;]+?)\s+from\s+"(\.{1,2}\/[^"]+)"/gm)) {
    if (/^type\s/.test(m[1])) continue;
    const base = join(dirname(file), m[2].replace(/\.(ts|js)$/, ""));
    const target = [`${base}.ts`, join(base, "index.ts")].find((x) => existsSync(x));
    if (!target) continue;
    const named = m[1].match(/\{([^}]*)\}/);
    for (const part of named ? named[1].split(",") : []) {
      const [orig, alias] = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
      if (orig) out.imports.set((alias ?? orig).trim(), { file: target, name: orig.trim() });
    }
  }
  // Dynamic imports (#1764 review: users.ts reached closePersonalMailOnDisable through
  // `const { … } = await import("../lib/mail-provision")`, which the scan missed):
  // `const { a, b: c } = await import("./x")` and `(await import("./x")).a(`.
  const resolve = (spec) => {
    const base = join(dirname(file), spec.replace(/\.(ts|js)$/, ""));
    return [`${base}.ts`, join(base, "index.ts")].find((x) => existsSync(x));
  };
  for (const m of src.matchAll(/\{([^{}]*)\}\s*=\s*await\s+import\(\s*["'`](\.{1,2}\/[^"'`]+)["'`]\s*\)/g)) {
    const target = resolve(m[2]);
    if (!target) continue;
    for (const part of m[1].split(",")) {
      const [orig, alias] = part.trim().split(/\s*:\s*/);
      if (orig && /^\w+$/.test(orig) && !out.imports.has((alias ?? orig).trim())) out.imports.set((alias ?? orig).trim(), { file: target, name: orig.trim() });
    }
  }
  // Namespace imports (#1764 follow-up): `import * as m from "./x"` and
  // `const m = await import("./x")`, then `m.fn(`.
  for (const m of src.matchAll(/^import\s+\*\s+as\s+(\w+)\s+from\s+"(\.{1,2}\/[^"]+)"/gm)) {
    const target = resolve(m[2]);
    if (target) out.namespaces.set(m[1], target);
  }
  for (const m of src.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*await\s+import\(\s*["'`](\.{1,2}\/[^"'`]+)["'`]\s*\)/g)) {
    const target = resolve(m[2]);
    if (target) out.namespaces.set(m[1], target);
  }
  for (const m of src.matchAll(/\(\s*await\s+import\(\s*["'`](\.{1,2}\/[^"'`]+)["'`]\s*\)\s*\)\.(\w+)/g)) {
    const target = resolve(m[1]);
    if (target && !out.imports.has(m[2])) out.imports.set(m[2], { file: target, name: m[2] });
  }
  return out;
}
/**
 * Pure caches that mirror other data, not records anyone keeps: list
 * snapshots, caches, edit presence, "replying" markers, mirror logs, the keys
 * that let a retried save find its first answer. Clearing
 * those is never a delete, on any route. Any other table a route deletes from
 * must be named for THAT route in mcp-write-overrides.json (allowDelete, with
 * the reason) — a table not named there still makes the route never.
 */
const DERIVED_TABLE = /(_snapshot|_cache|_presence|_replying|_mirror_log)$|^idempotency_keys$/;
/** Comments are not code: a DELETE FROM in a comment deletes nothing. */
const stripComments = (t) => t.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
const DEL_SQL = /\bDELETE\s+FROM\s+["`]?(\w+)/gi;
/** DELETE FROM ${table}: the table is chosen at run time, so it counts as "(dynamic)" — a delete unless the route's override names "(dynamic)". */
const DEL_DYN = /\bDELETE\s+FROM\s+["`]?\$\{/i;
const SOFT_DEL = /\bSET\b[^;`"]{0,200}?\b(deleted_?at|is_?deleted|trashed|trashed_?at)\s*=/i;
const INS_SQL = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO)\s+["`]?(\w+)/gi;
/** Tables the handler (and what it calls) deletes from / inserts into; soft = it soft-deletes. */
function deletesIn(text, file) {
  const del = new Set();
  const ins = new Set();
  let soft = false;
  const seen = new Set();
  const walk = (t0, f, depth) => {
    const t = stripComments(t0);
    for (const m of t.matchAll(DEL_SQL)) if (!DERIVED_TABLE.test(m[1].toLowerCase())) del.add(m[1].toLowerCase());
    if (DEL_DYN.test(t)) del.add("(dynamic)");
    for (const m of t.matchAll(INS_SQL)) ins.add(m[1].toLowerCase());
    if (SOFT_DEL.test(t)) soft = true;
    if (depth >= 3) return;
    const mod = functionsOf(f);
    for (const m of t.matchAll(/\b(\w+)\s*(?:<[^<>()]*>)?\(/g)) {
      const name = m[1];
      let target = null;
      if (mod.fns.has(name)) target = { file: f, name };
      else if (mod.imports.has(name)) target = mod.imports.get(name);
      if (!target) continue;
      const key = `${target.file}#${target.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const body = functionsOf(target.file).fns.get(target.name);
      if (body) walk(body, target.file, depth + 1);
    }
    for (const m of t.matchAll(/\b(\w+)\.(\w+)\s*(?:<[^<>()]*>)?\(/g)) {
      const file = mod.namespaces.get(m[1]);
      if (!file) continue;
      const key = `${file}#${m[2]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const body = functionsOf(file).fns.get(m[2]);
      if (body) walk(body, file, depth + 1);
    }
  };
  walk(text, file, 0);
  return { del: [...del].sort(), ins, soft };
}

for (const { mt, file, hs } of perFile) {
  for (const h of hs) {
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(h.method)) continue;
    const path = join2(mt.prefix, h.path);
    const b = bodyKeysIn(h.text);
    const watched = WATCHED.some((w) => w.path === path && w.methods.includes(h.method));
    const ownAudit = /emitAudit\(|buildAuditStatement\(|writeAudit\(|recordAudit\(/.test(h.text);
    const auditBefore = ownAudit && /before\s*:/.test(h.text);
    const e = {
      method: h.method,
      path,
      module: segs(path)[1] ?? "",
      file: file.slice(ROOT.length + 1).replaceAll("\\", "/"),
      permissions: [...new Set([...(h.fileGate ?? []), ...permissionsIn(h.text, h.consts ?? new Map())])],
      bodyKeys: b.keys,
      readsBody: b.readsBody,
      bodyPassedOn: b.passesBodyOn,
      beforePath: h.method === "POST" && !segs(path).some(isParam) ? null : beforeReader(path, allGets),
      audit: watched ? "watched (before+after)" : ownAudit ? (auditBefore ? "route (before+after)" : "route (after only)") : "none",
    };
    if (h.method !== "DELETE") {
      const d = deletesIn(h.text, h.file ?? file);
      if (d.del.length || d.soft) {
        e.deletesRows = { tables: d.del, soft: d.soft, inserts: [...d.ins].filter((t) => d.del.includes(t)).sort() };
      }
    }
    const auth = authTier(mt.prefix, mt.beforeGate, path);
    Object.assign(e, tierFor(e, auth));
    entries.push(e);
  }
}

const overrides0 = existsSync(OVERRIDES) ? JSON.parse(readFileSync(OVERRIDES, "utf8")) : {};
for (const x of overrides0.extra ?? []) {
  entries.push({ method: x.method, path: x.path, module: segs(x.path)[1] ?? "", file: x.file, permissions: x.permissions ?? [], bodyKeys: x.bodyKeys ?? [], readsBody: true, bodyPassedOn: false, beforePath: x.beforePath ?? null, audit: x.audit ?? "none", tier: x.tier, reason: x.reason ?? "", reviewed: true });
}
const overrides = existsSync(OVERRIDES) ? JSON.parse(readFileSync(OVERRIDES, "utf8")) : { routes: {} };
for (const e of entries) {
  const o = overrides.routes?.[`${e.method} ${e.path}`];
  if (o) {
    if (o.tier) e.tier = o.tier;
    if (o.reason !== undefined) e.reason = o.reason;
    if (Array.isArray(o.bodyKeys)) e.bodyKeys = o.bodyKeys;
    if (o.beforePath !== undefined) e.beforePath = o.beforePath;
    if (o.label) e.label = o.label;
    if (o.allowDelete) e.allowDelete = o.allowDelete;
    if (o.revokes) e.revokes = o.revokes;
    if (Array.isArray(o.noClear)) e.noClear = o.noClear;
    // Body schema (mcp-gaps 2026-12-16): {key: type}; its keys are the only keys the route takes.
    if (o.body && typeof o.body === "object") {
      e.bodyKeys = Object.keys(o.body).sort();
      e.bodyTypes = o.body;
    }
    if (o.noBody) e.readsBody = false;
    if (Array.isArray(o.subjectKeys)) e.subjectKeys = o.subjectKeys;
    if (o.beforePick) e.beforePick = o.beforePick;
    if (o.onlyWhen) e.onlyWhen = o.onlyWhen;
    if (o.mergeLists) e.mergeLists = o.mergeLists;
    if (o.upsertLists) e.upsertLists = o.upsertLists;
    if (o.beforeFields) e.beforeFields = o.beforeFields;
    if (Array.isArray(o.valueLists)) e.valueLists = o.valueLists;
    e.reviewed = true;
  }
}
// kv-config: the generic PUT /api/kv-config/:key is never callable (the same
// table holds the AI connector's own switches); each settings key the ERP
// screens write is its own catalogued route, with its own tier.
for (const [key, k] of Object.entries(overrides.kvKeys ?? {})) {
  const generic = entries.find((e) => e.method === "PUT" && e.path === "/api/kv-config/:key");
  entries.push({
    method: "PUT",
    path: `/api/kv-config/${key}`,
    module: "kv-config",
    file: generic?.file ?? "src/api/routes/kv-config.ts",
    permissions: generic?.permissions ?? ["users:update"],
    bodyKeys: k.bodyKeys ?? [],
    readsBody: true,
    bodyPassedOn: true,
    beforePath: `/api/kv-config/${key}`,
    audit: generic?.audit ?? "none",
    tier: k.tier,
    reason: k.reason ?? "",
    ...(k.value ? { value: k.value } : {}),
    label: k.label,
    via: "PUT /api/kv-config/:key",
    reviewed: true,
  });
}

// NO DELETE, EVER (owner 2026-12-15). Applied after every override, so no hand
// decision can make a delete callable; mcp-change.ts isDeleteRoute applies the
// same rule again at run time, whatever this file says.
// Keep in step with mcp-change.ts DELETE_WORD / DELETE_PHRASE (tests/mcp-write-coverage.test.mjs checks).
const DELETE_WORD = /^(delete|remove|purge|destroy|erase|wipe|trash|discard|cleanup|prune|archive|dedupe|dedup|merge|clear|rebuild|revoke|scrap|hide)$/i;
const DELETE_PHRASE = /zero-?out/i;
// Keep in step with mcp-change.ts NOT_A_DELETE: a delete word in the path, a handler that keeps the record.
const NOT_A_DELETE = [
  { method: "POST", re: /^\/api\/worker-penalties\/(?::id|[A-Za-z0-9._~-]{1,120})\/revoke$/ },
  { method: "POST", re: /^\/api\/service-orders\/(?::id|[A-Za-z0-9._~-]{1,120})\/returns\/(?::rid|[A-Za-z0-9._~-]{1,120})\/scrap$/ },
];
const NO_DELETE_REASON = "delete / remove: the AI connector never deletes anything (owner rule, no switch turns it on)";
const OWN_LINES_NO_READ_REASON = "rewrites its own lines from the body, and the ERP has no read-back to check that every line is sent again: a call could drop a line, which is a delete";
const ROWS_DELETE_REASON = "deletes rows (DELETE FROM / soft delete in the handler or a helper it calls): the AI connector never deletes anything";
for (const e of entries) {
  const words = e.path.split("/").filter(Boolean).flatMap((seg) => (seg.startsWith(":") ? (/\{([^}]*)\}/.exec(seg)?.[1] ?? "").split("|") : [seg])).flatMap((w) => w.split(/[-_.]/));
  const keeps = NOT_A_DELETE.some((x) => x.method === e.method && x.re.test(e.path));
  if (e.method === "DELETE" || (!keeps && (words.some((w) => DELETE_WORD.test(w)) || DELETE_PHRASE.test(e.path)))) {
    e.tier = "never";
    e.reason = NO_DELETE_REASON;
  } else if (e.deletesRows) {
    // The tables this route may clear (named, with the reason, in the overrides); anything else it deletes is a delete.
    const dr = e.deletesRows;
    const allow = e.allowDelete ?? {};
    const allowed = new Set(allow.tables ?? []);
    dr.allowed = dr.tables.filter((t) => allowed.has(t));
    dr.unallowed = dr.tables.filter((t) => !allowed.has(t));
    dr.softAllowed = !!allow.soft;
    // A PUT / PATCH that deletes only tables it inserts into again rewrites its own lines (a call may never drop one).
    dr.replacesOwnLines = dr.unallowed.length > 0 && (e.method === "PUT" || e.method === "PATCH") && dr.unallowed.every((t) => dr.inserts.includes(t));
    delete dr.inserts;
    // "own lines": the route rewrites the record's lines from the body — callable only with a read-back to check that every line is sent again.
    const ownLinesNoRead = /^own lines/i.test(allow.why ?? "") && dr.allowed.length > 0 && !allow.ownLines;
    if ((dr.soft && !dr.softAllowed) || (dr.unallowed.length && !dr.replacesOwnLines) || ownLinesNoRead) {
      if (e.tier !== "never") {
        e.tier = "never";
        e.reason = ownLinesNoRead && !dr.unallowed.length && !(dr.soft && !dr.softAllowed) ? OWN_LINES_NO_READ_REASON : ROWS_DELETE_REASON;
      }
    } else if (dr.replacesOwnLines && e.tier === "normal") {
      e.tier = "high";
      e.reason = `a whole-record edit that rewrites its own lines (${dr.unallowed.join(", ")}): high, and a call may never drop a line`;
    }
  }
}
entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.method < b.method ? -1 : 1));

const count = (f) => entries.filter(f).length;
// Printed, not written: a line number or a total in the file changed with nearly
// every commit, and two branches that both touched a route file always conflicted.
const totals = {
  routes: entries.length,
  normal: count((e) => e.tier === "normal"),
  high: count((e) => e.tier === "high"),
  never: count((e) => e.tier === "never"),
  neverDelete: count((e) => e.tier === "never" && e.reason === NO_DELETE_REASON),
  neverDeletesRows: count((e) => e.tier === "never" && e.reason === ROWS_DELETE_REASON),
  noOwnAudit: count((e) => e.audit === "none"),
  afterOnlyAudit: count((e) => e.audit === "route (after only)"),
  noBeforeReader: count((e) => e.tier !== "never" && e.method !== "POST" && !e.beforePath),
};
const catalog = { generatedBy: "scripts/gen-mcp-write-catalog.mjs", routes: entries };
// Bank details are never sent through the AI connector on any route (owner 2026-12-17): kept out of every
// route's bodyKeys. Same pattern as isBankKey in src/api/lib/mcp-change.ts (an amount, *Sen, is not a bank detail).
const BANK_KEY = /(^bank|bank(acc|account|name|details|no|code)|^iban$|^swift|accountno$|account_no$|accountnumber$|account_number$)/i;
// Except WHICH company account a payment / cash-flow line belongs to (COMPANY_ACCOUNT_KEYS in mcp-change.ts),
// checked against the company's registered accounts at propose and execute.
const COMPANY_ACCOUNT_KEYS = { "POST /api/payments": "bankAccount", "POST /api/accounting/other-party-payments": "bankAccount", "POST /api/cash-flow": "bankAccountId" };
const keepKey = (e, k) => !(BANK_KEY.test(k) && !/Sen$/.test(k)) || COMPANY_ACCOUNT_KEYS[`${e.method} ${e.path}`] === k;
for (const e of entries) {
  e.bodyKeys = e.bodyKeys.filter((k) => keepKey(e, k));
  // The override body schema too: a bank key is not even listed to the AI (the fence refuses it anyway).
  if (e.bodyTypes) e.bodyTypes = Object.fromEntries(Object.entries(e.bodyTypes).filter(([k]) => keepKey(e, k)));
}
const json = JSON.stringify(catalog, null, 1) + "\n";

if (process.argv.includes("--csv")) {
  const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  console.log(["method", "path", "module", "tier", "reason", "permissions", "bodyKeys", "beforePath", "audit", "file"].join(","));
  for (const e of entries) console.log([e.method, e.path, e.module, e.tier, e.reason, e.permissions.join(" "), e.bodyKeys.join(" "), e.beforePath ?? "", e.audit, e.file].map(q).join(","));
} else if (process.argv.includes("--check")) {
  const cur = existsSync(OUT) ? readFileSync(OUT, "utf8").replace(/\r\n/g, "\n") : "";
  if (cur !== json) {
    console.error("src/api/lib/mcp-write-catalog.json is stale — run: node scripts/gen-mcp-write-catalog.mjs");
    process.exit(1);
  }
  console.log(`catalog up to date: ${entries.length} write routes`);
} else {
  writeFileSync(OUT, json);
  console.log(JSON.stringify(totals));
}
