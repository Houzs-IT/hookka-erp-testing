#!/usr/bin/env node
// ---------------------------------------------------------------------------
// mcp-usage-coverage.mjs — what people change in the ERP vs what the AI
// connector may do (owner 2026-12-17).
//
//   node --import tsx/esm scripts/mcp-usage-coverage.mjs <summary.json> [--min 5]
//
// <summary.json> is a change-log summary: the reply of the AI connector's
// system_changes {mode: "summary", days: 30} (its "Fields hidden ..." head
// line is skipped), or the body of GET /api/audit-events/feed?mode=summary.
// Each module x action is matched to the AI write catalog
// (src/api/lib/mcp-write-catalog.json) and its tier, and three lists print:
//
//   1. used often, and the AI can do it (a normal / high route);
//   2. used often, but every matching route is tier never and NOT for a hard
//      rule (delete, sign-in / passwords / users and roles, file upload, the
//      worker app): candidates to open up, each with the catalog's reason;
//   3. used, but no catalog route matches (writes made outside an API route,
//      or a name the catalog does not use).
//
// Counts only: the output carries module names, actions and numbers, never a
// document, a person or an amount, so it can go in an issue as it is.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { auditModuleOf } from "../src/api/lib/audit-modules.ts";

const CATALOG = JSON.parse(readFileSync(new URL("../src/api/lib/mcp-write-catalog.json", import.meta.url), "utf8"));

/** A "never" reason that is an owner hard rule: never opened, whatever the usage. */
export const HARD_RULE = /(delete|remove|deletes rows|sign-in|password|session|2fa|totp|users \/ roles|access|file upload|binary file|worker app|worker phone app|worker portal|in-app ai assistant|exfiltration|own switches)/i;
/** Not an employee action at all (cron, device / public link, machine hook, a typing signal): never a candidate either. */
export const NOT_EMPLOYEE = /^(internal job|no-login|machine-to-machine|a typing-presence)/i;

/** The change-log rows {resource, action, n} from any of the accepted shapes. */
export function usageRows(input) {
  let v = input;
  if (typeof v === "string") {
    const at = v.indexOf("{");
    v = JSON.parse(at >= 0 ? v.slice(at) : v);
  }
  const d = v?.data && !Array.isArray(v.data) ? v.data : v;
  if (Array.isArray(d?.byResourceAction)) return d.byResourceAction.map((r) => ({ resource: String(r.resource), action: String(r.action), n: Number(r.n) || 0 }));
  if (Array.isArray(d?.byModule)) {
    return d.byModule.flatMap((m) => Object.entries(m.actions ?? {}).map(([action, n]) => ({ resource: String(m.module), action, n: Number(n) || 0 })));
  }
  throw new Error("not a change-log summary: expected data.byResourceAction or byModule");
}

const kebab = (s) => String(s).replace(/_/g, "-").toLowerCase();

/** The catalog routes a module x action could have been made through. */
export function matchRoutes(resource, action, routes = CATALOG.routes) {
  const res = kebab(resource);
  const perm = auditModuleOf(resource).perm;
  const act = kebab(action);
  const inModule = routes.filter((r) => {
    const p = r.path.toLowerCase();
    return p === `/api/${res}` || p.startsWith(`/api/${res}/`) || (r.permissions ?? []).some((x) => x.startsWith(`${perm}:`) || x.startsWith(`${res}:`));
  });
  const verb = (r) => {
    const last = r.path.split("/").filter(Boolean).pop() ?? "";
    const actionPath = !last.startsWith(":") && r.path.split("/").filter(Boolean).length > 2;
    if (act === "create") return r.method === "POST" && !actionPath;
    if (act === "update") return r.method === "PUT" || r.method === "PATCH";
    if (act === "delete") return r.method === "DELETE";
    return r.path.toLowerCase().includes(act) || (r.reason ?? "").toLowerCase().includes(`action: ${act}`);
  };
  return inModule.filter(verb);
}

const RANK = { normal: 0, high: 1, never: 2 };

export function coverage(rows, { min = 5 } = {}) {
  const agg = new Map();
  for (const r of rows) {
    const k = `${r.resource}\u0000${r.action}`;
    agg.set(k, (agg.get(k) ?? 0) + r.n);
  }
  const aiCan = [];
  const openUp = [];
  const noRoute = [];
  for (const [k, n] of [...agg].sort((a, b) => b[1] - a[1])) {
    const [resource, action] = k.split("\u0000");
    const routes = matchRoutes(resource, action);
    const entry = { module: resource, action, changes: n };
    if (!routes.length) {
      noRoute.push(entry);
      continue;
    }
    if (n < min) continue;
    const best = routes.reduce((a, b) => (RANK[b.tier] < RANK[a.tier] ? b : a));
    if (best.tier !== "never") {
      aiCan.push({ ...entry, tier: best.tier, route: `${best.method} ${best.path}` });
      continue;
    }
    const soft = routes.filter((r) => !HARD_RULE.test(r.reason ?? "") && !NOT_EMPLOYEE.test(r.reason ?? ""));
    if (soft.length) openUp.push({ ...entry, routes: soft.slice(0, 3).map((r) => `${r.method} ${r.path}: ${r.reason}`) });
  }
  return { min, aiCan, openUp, noRoute };
}

function print({ min, aiCan, openUp, noRoute }) {
  const out = [];
  out.push(`1. Used often (${min}+ changes) and the AI can do it: ${aiCan.length}`);
  for (const e of aiCan) out.push(`   ${e.module} ${e.action}: ${e.changes}  [${e.tier}] ${e.route}`);
  out.push("", `2. Used often, but the AI may not (tier never, not a hard rule): ${openUp.length}`);
  for (const e of openUp) {
    out.push(`   ${e.module} ${e.action}: ${e.changes}`);
    for (const r of e.routes) out.push(`      ${r}`);
  }
  out.push("", `3. Used, but no catalog route matches: ${noRoute.length}`);
  for (const e of noRoute) out.push(`   ${e.module} ${e.action}: ${e.changes}`);
  return out.join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--"));
  const mi = args.indexOf("--min");
  const min = mi >= 0 ? Number(args[mi + 1]) || 5 : 5;
  if (!file) {
    console.error("usage: node --import tsx/esm scripts/mcp-usage-coverage.mjs <summary.json> [--min 5]");
    process.exit(2);
  }
  console.log(print(coverage(usageRows(readFileSync(file, "utf8")), { min })));
}
