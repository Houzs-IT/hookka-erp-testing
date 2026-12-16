// The golden exam's seeded ERP (mcp/golden/seed.json, ZZTEST rows only) and the
// way a case is run: through routes/mcp.ts runToolAs, the same callTool path a
// real connector call takes, with the in-process app replaced by the seed.
import { readFileSync } from "node:fs";

const golden = (f) => new URL(`../mcp/golden/${f}`, import.meta.url);
export const SEED = JSON.parse(readFileSync(golden("seed.json"), "utf8"));
export const BASELINE = JSON.parse(readFileSync(golden("baseline.json"), "utf8"));
export const CASES = readFileSync(golden("cases.jsonl"), "utf8")
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l));
export const SEED_NOW = Date.parse(SEED.now);

const mcp = await import("../src/api/routes/mcp.ts");

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const matches = (when, q) => Object.entries(when).every(([k, v]) => String(q.get(k) ?? "") === String(v));

function filterRows(route, q) {
  let rows = route.rows ?? [];
  for (const [key, field] of Object.entries(route.filters ?? {})) {
    const want = q.get(key);
    if (want === null || want === "") continue;
    const w = want.toLowerCase();
    if (Array.isArray(field)) rows = rows.filter((r) => field.some((f) => String(r[f] ?? "").toLowerCase().includes(w)));
    else rows = rows.filter((r) => w.split(",").includes(String(r[field] ?? "").toLowerCase()));
  }
  return rows;
}

/** The seeded app: every GET the connector makes answers from seed.json, as the principal sees it. */
function seededApp(principal) {
  const who = SEED.principals[principal];
  return {
    routes: [],
    fetch(req) {
      const u = new URL(req.url);
      const path = u.pathname;
      if (who.deny.some((d) => path === d || path.startsWith(d))) return json(403, { success: false, error: "Forbidden" });
      const route = who.routes?.[path] ?? SEED.routes[path];
      if (!route) return json(404, { success: false, error: "Not found" });
      if (route.list) {
        const rows = filterRows(route, u.searchParams);
        return json(200, { success: true, data: rows, total: rows.length });
      }
      if (route.variants) return json(200, (route.variants.find((v) => !v.when || matches(v.when, u.searchParams)) ?? { body: {} }).body);
      return json(200, route.body);
    },
  };
}

/** A database that accepts the connector's bookkeeping (call log, switches), has no rows, and keeps what the call log was given. */
function emptyDb(logged) {
  const prepare = (sql) => {
    const stmt = {
      bind: (...v) => {
        if (/INSERT INTO mcp_calls/i.test(sql)) logged.push(...v);
        return stmt;
      },
      run: async () => ({ success: true }),
      all: async () => ({ results: [] }),
      first: async () => null,
      raw: async () => [],
    };
    return stmt;
  };
  return { prepare, batch: async () => [], exec: async () => ({}) };
}

/** A Hono-like context for one principal. */
function fakeContext(principal, logged) {
  const vars = new Map();
  const db = emptyDb(logged);
  return {
    req: { url: "https://hookka.zztest.invalid/api/mcp", header: () => undefined, method: "POST" },
    // A non-admin role's permissions come from the seed (principals.<name>.permissions), read the way rbac.ts reads its cache.
    env: { DB: db, SESSION_CACHE: { get: async (key) => (key === `rbac:perms:${SEED.principals[principal].role}` ? SEED.principals[principal].permissions ?? [] : null), put: async () => {} } },
    var: { DB: db },
    executionCtx: { waitUntil: () => {}, passThroughOnException: () => {} },
    get: (k) => vars.get(k),
    set: (k, v) => vars.set(k, v),
    principal,
  };
}

/** One golden case's answer, through runToolAs (callTool). */
export async function answerFor(c) {
  const who = SEED.principals[c.principal];
  if (!who) throw new Error(`no principal ${c.principal} in seed.json`);
  mcp.setMcpApp(seededApp(c.principal));
  const logged = [];
  const ctx = fakeContext(c.principal, logged);
  const id = { tokenId: `zztest-${c.principal}`, userId: who.userId, clientId: "zztest-exam", role: who.role, orgId: null, name: who.label };
  const r = await mcp.runToolAs(ctx, id, `hk_mcp_zztest_${c.principal}`, c.tool, c.args ?? {});
  await new Promise((r) => setImmediate(r));
  return { text: r.content?.[0]?.text ?? "", isError: !!r.isError, logged };
}

/** A path into an answer: dot steps, a number picks an array item, [key=value] the item whose key equals value. The grader's own copy, so changing the product code cannot change how answers are graded. */
export function valueAt(body, path) {
  let cur = body;
  for (const step of path.match(/\[[^\]]*\]|[^.]+/g) ?? []) {
    if (cur === undefined || cur === null) return undefined;
    const sel = /^\[(\w+)=(.*)\]$/.exec(step);
    const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);
    if (sel) cur = Array.isArray(cur) ? cur.find((x) => isObj(x) && String(x[sel[1]]) === sel[2]) : undefined;
    else if (/^\d+$/.test(step)) cur = Array.isArray(cur) ? cur[Number(step)] : undefined;
    else cur = isObj(cur) ? cur[step] : undefined;
  }
  return cur;
}

/** The value a check looks at: a path into the JSON answer, the whole text for "$text", or what the call log was given for "$logged". */
export function actualOf(text, path, logged = []) {
  if (path === "$text") return text;
  if (path === "$logged") return logged;
  try {
    return valueAt(JSON.parse(text.replace(/^Fields hidden for this person: .*\.\n/, "")), path);
  } catch {
    return undefined;
  }
}

/** Whether one check holds. */
export function passes(text, ch, logged = []) {
  const v = actualOf(text, ch.path, logged);
  if (ch.absent) return v === undefined;
  if (ch.excludes !== undefined) return Array.isArray(v) ? !v.includes(ch.excludes) : typeof v === "string" ? !v.includes(ch.excludes) : v === undefined;
  if (Array.isArray(v) && ch.contains !== undefined) return v.includes(ch.contains);
  if (ch.contains !== undefined) return typeof v === "string" && v.includes(ch.contains);
  return JSON.stringify(v) === JSON.stringify(ch.equals);
}
