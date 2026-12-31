// ---------------------------------------------------------------------------
// mcp-system-changes.ts — the AI connector's system_changes (owner 2026-12-17):
// every change made anywhere in the ERP, read as the signed-in person, so the
// AI can answer "who changed what, when" and see what the system is used for.
//
//   summary: counts by module x action over 7 / 30 / 90 days, the top people,
//            changes by source and a daily trend (Malaysia days);
//   feed:    the changes themselves, newest first, filtered by module, action,
//            person, document or Malaysia date range, paged up to 500.
//
// Permission, twice: GET /api/audit-events/feed returns only the modules the
// person may read (lib/audit-modules.ts; sign-in / account / settings events
// are Super Admin only), and this file drops any row or count whose module the
// person may not read again. Each row's before / after goes through the same
// field redactor as every other read (price / cost / salary, by that row's
// module), and sign-in secrets and identity numbers (IC, passport, bank
// account) are removed for everyone, before any change is worked out.
// ---------------------------------------------------------------------------
import { auditModuleOf, stripNeverShown } from "./audit-modules";
import { malaysiaTime } from "./mcp-change-history";
import { sameValue } from "./audit-diff";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (v == null ? "" : String(v).trim());

export const SYSTEM_CHANGES_TOOL = {
  name: "system_changes",
  title: "Every change in the ERP: who changed what, when",
  description:
    "The whole ERP's change log, as the signed-in person: only the modules they may read (sign-in and account events: Super Admin only), amounts they may not see hidden. mode=summary (default): how many creates / updates / deletes / approvals per module over the last 7, 30 or 90 days, the people who changed most, changes by source (web, worker app, AI connector, scheduled job) and a daily trend: use it to see what the system is used for. mode=feed: the changes themselves, newest first: WHEN (Malaysia time), WHO, WHAT (module, action, document number), the SOURCE and the fields changed (from -> to) where stored; filter by module, action, person, document, from / to (YYYY-MM-DD); up to 500 a page. For one document's full trail use change_history. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["summary", "feed"], description: "summary (counts, default) or feed (the changes)" },
      days: { type: "integer", enum: [7, 30, 90], description: "summary: the window in days (default 7)" },
      module: { type: "string", description: "feed: one module as the log names it, e.g. sales-orders, delivery-orders, job-cards, payroll" },
      action: { type: "string", description: "feed: one action, e.g. create, update, delete, approve, post, void" },
      person: { type: "string", description: "feed: a user id or part of a name" },
      document: { type: "string", description: "feed: a document number (e.g. SO-2611-011) or row id" },
      from: { type: "string", description: "feed: first Malaysia day, YYYY-MM-DD (default 7 days ago)" },
      to: { type: "string", description: "feed: last Malaysia day, YYYY-MM-DD (default today)" },
      limit: { type: "integer", description: "feed: rows per page, newest first (default 100, at most 500)" },
      page: { type: "integer", description: "feed: page number (default 1)" },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

/** Where a change came from, in words. */
export function sourceWord(raw: unknown): string {
  const s = str(raw).toLowerCase();
  if (!s || s === "ui") return "web";
  if (s === "ai-connector") return "AI connector";
  if (s === "cron" || s === "system") return "scheduled job";
  if (s === "scan" || /worker/.test(s)) return "worker app";
  if (s === "api") return "API";
  if (s === "admin") return "admin";
  return s;
}

/** Keys that hold a document number, most specific first. */
const DOC_KEYS = ["companySOId", "soNo", "doNo", "poNo", "grnNo", "invoiceNo", "piNo", "cnNo", "dnNo", "jobCardNo", "poNumber", "docNo", "number", "code", "empNo"];

export function documentNumber(before: Obj | null, after: Obj | null): string {
  for (const k of DOC_KEYS) {
    const v = str((after ?? {})[k]) || str((before ?? {})[k]);
    if (v) return v;
  }
  return "";
}

export type Redact = (v: unknown) => { value: unknown; removed: Set<string> };
export type SystemChangesDeps = {
  /** GET /api/audit-events/feed as the person. */
  get(query: Record<string, string>): Promise<{ ok: boolean; status: number; body: unknown; message?: string }>;
  /** May the person read this audit resource's changes? (module read right; security events Super Admin only) */
  mayRead(resource: string): Promise<boolean>;
  /** The field redactor for a row of this module. */
  redactorFor(resource: string): Promise<Redact>;
};
export type SystemChangesReply = { text: string; isError: boolean; status: number; note: string; target: string };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** One feed row as the reader wants it; hidden collects the redacted families. */
export async function feedEntry(row: unknown, deps: Pick<SystemChangesDeps, "redactorFor">, hidden: Set<string>): Promise<Obj> {
  const r = obj(row);
  const resource = str(r.resource);
  const redact = await deps.redactorFor(resource);
  const clean = (v: unknown): Obj | null => {
    if (v === null || v === undefined) return null;
    const a = stripNeverShown(v);
    if (a.removed) hidden.add("identity");
    const b = redact(a.value);
    for (const f of b.removed) hidden.add(f);
    return obj(b.value);
  };
  const before = clean(r.before);
  const after = clean(r.after);
  const doc = documentNumber(before, after);
  const out: Obj = {
    when: malaysiaTime(r.ts),
    who: str(r.actorUserName) || str(r.actorUserId) || (/^(cron|system)$/i.test(str(r.source)) ? "System" : "not recorded"),
    action: str(r.action),
    module: resource,
    document: doc || str(r.resourceId),
    source: sourceWord(r.source),
  };
  if (str(r.actorRole)) out.role = str(r.actorRole);
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
  const changes = keys
    .filter((k) => !(before && after && !(k in after)) && !sameValue((before ?? {})[k], (after ?? {})[k]))
    .slice(0, 40)
    .map((k) => ({ field: k, from: before ? (before[k] ?? null) : null, to: after ? (after[k] ?? null) : null }));
  if (changes.length) out.changes = changes;
  if (doc) out.fullHistory = `change_history {number: "${doc}"}`;
  return out;
}

export async function runSystemChanges(deps: SystemChangesDeps, args: Obj): Promise<SystemChangesReply> {
  const mode = args.mode === "feed" ? "feed" : "summary";
  const fail = (text: string, status: number, note: string, target: string): SystemChangesReply => ({ text, isError: true, status, note, target });
  const q: Record<string, string> = { mode };
  if (mode === "summary") {
    q.days = String([7, 30, 90].includes(Number(args.days)) ? Number(args.days) : 7);
  } else {
    for (const k of ["from", "to"] as const) {
      const v = str(args[k]);
      if (v && !DAY.test(v)) return fail(`Give ${k} as YYYY-MM-DD (a Malaysia day).`, 400, "bad date", "changes:feed");
      if (v) q[k] = v;
    }
    const map: [string, string, number][] = [["module", "resource", 80], ["action", "action", 40], ["person", "person", 80], ["document", "document", 80]];
    for (const [a, k, n] of map) if (str(args[a])) q[k] = str(args[a]).slice(0, n);
    q.limit = String(Number.isInteger(Number(args.limit)) && Number(args.limit) > 0 ? Math.min(Number(args.limit), 500) : 100);
    q.page = String(Number.isInteger(Number(args.page)) && Number(args.page) > 0 ? Math.min(Number(args.page), 1000) : 1);
  }
  const target = `changes:${mode}${mode === "summary" ? `:${q.days}d` : [q.resource, q.action, q.document].filter(Boolean).map((x) => `:${x}`).join("")}`.slice(0, 200);
  const r = await deps.get(q);
  if (!r.ok) return fail(r.status === 403 ? "You do not have permission to read the change log." : r.message || `The ERP answered HTTP ${r.status}.`, r.status, r.status === 403 ? "no permission" : "read failed", target);
  const body = obj(r.body);
  const scope = obj(body.scope);
  const hidden = new Set<string>();
  const out: Obj = {
    mode,
    times: "Malaysia time (MYT, UTC+8)",
    from: malaysiaTime(scope.from),
    to: malaysiaTime(scope.to),
  };
  if (Number(scope.changesNotShown) > 0) out.notShown = `${Number(scope.changesNotShown)} change(s) in modules you may not read are not shown or counted.`;

  if (mode === "summary") {
    const d = obj(body.data);
    const rows: Obj[] = [];
    for (const x of arr(d.byResourceAction).map(obj)) if (await deps.mayRead(str(x.resource))) rows.push(x);
    const byModule = new Map<string, { module: string; total: number; actions: Record<string, number> }>();
    for (const x of rows) {
      const m = str(x.resource);
      const e = byModule.get(m) ?? { module: m, total: 0, actions: {} };
      const n = Number(x.n) || 0;
      e.total += n;
      e.actions[str(x.action)] = (e.actions[str(x.action)] ?? 0) + n;
      byModule.set(m, e);
    }
    const modules = [...byModule.values()].sort((a, b) => b.total - a.total);
    out.days = Number(q.days);
    out.totalChanges = modules.reduce((s, m) => s + m.total, 0);
    out.byModule = modules.map((m) => ({ ...m, erpModule: auditModuleOf(m.module).perm }));
    out.topPeople = arr(d.topPeople).map(obj).map((p) => ({ who: str(p.actorUserName) || str(p.actorUserId) || "System / not recorded", changes: Number(p.n) || 0 }));
    out.bySource = arr(d.bySource).map(obj).map((s) => ({ source: sourceWord(s.source), changes: Number(s.n) || 0 }));
    out.daily = arr(d.daily).map(obj).map((x) => ({ day: str(x.day), changes: Number(x.n) || 0 }));
    out.next = "For the changes themselves: system_changes {mode: \"feed\", module, action, from, to}.";
  } else {
    const entries: Obj[] = [];
    let dropped = 0;
    for (const row of arr(body.data)) {
      if (!(await deps.mayRead(str(obj(row).resource)))) {
        dropped++;
        continue;
      }
      entries.push(await feedEntry(row, deps, hidden));
    }
    out.page = Number(body.page) || Number(q.page);
    out.count = entries.length;
    out.hasMore = body.hasMore === true;
    if (dropped) out.notShown = `${out.notShown ? `${String(out.notShown)} ` : ""}${dropped} more row(s) were outside your modules and are not shown.`;
    out.entries = entries;
    if (body.searchStoppedAt) {
      const at = malaysiaTime(body.searchStoppedAt);
      out.searchStopped = `This search stopped early: it only looked at changes back to ${at}, so older ones may be missing. To see older changes, search again with "to" set to ${at.slice(0, 10)}. To search less at once, choose one module, person or action, or a shorter period.`;
    }
    if (out.hasMore) out.next = `More: system_changes {mode: "feed", page: ${out.page as number + 1}} with the same filters.`;
  }
  const head = hidden.size ? `Fields hidden for this person: ${[...hidden].join(", ")}.\n` : "";
  return { text: head + JSON.stringify(out), isError: false, status: 200, note: [...hidden].join(","), target };
}
