// ---------------------------------------------------------------------------
// mcp-alerts.ts — PR D: proactive alerts to the person responsible
// (rules: lib/mcp-alerts.ts; storage + loaders: lib/mcp-alerts-store.ts).
//
// TWO mounts (worker.ts):
//   /api/internal/mcp-alerts   POST /run — CRON_SECRET. Fired on every 30-minute
//                              agent heartbeat (routes/agent-heartbeat.ts); does
//                              its work ONCE per Malaysia day, on the first beat
//                              at or after ALERTS_CONFIG.runFromHourMyt (the day
//                              is claimed in mcp_alert_runs first). Pre-auth.
//                              ?dryRun=1 counts without writing.
//   /api/mcp-admin/alerts      session: GET / (the Alerts + My alerts cards),
//                              PUT /me {type, on} (any login: their own opt-out),
//                              PUT /admin {type, on} (Super Admin: the switch).
//
// And myAlertsAnswer — the read-only `my_alerts` MCP tool (routes/mcp.ts).
//
// AS THE PERSON. Who an item goes to comes from the data (the customer's
// salesperson, the PO's creator, the case owner, Finance / Procurement users);
// what each person is shown is decided with THEIR permissions (the context is
// switched to them for the lookups, the same way the connector runs a tool as
// them): no read on the module → nothing; a customer-scoped role never sees
// another salesperson's customer; money they may not see reads
// "hidden (no access)". Delivery is the in-app notification only.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { emitAudit } from "../lib/audit";
import { hasPermission, requireSuperAdmin } from "../lib/rbac";
import { constantTimeEqual } from "./delivery-agent";
import {
  ALERT_TYPES,
  ALERTS_CONFIG,
  alertRulesForDisplay,
  alertText,
  mytDay,
  orgOf,
  parseSwitchInput,
  pickToSend,
  routeAlerts,
  scopeAlert,
  type AlertType,
  type Recipient,
  type ScopedAlert,
} from "../lib/mcp-alerts";
import {
  alertSwitches,
  allOptOuts,
  claimRun,
  deliverAlerts,
  finishRun,
  lastRuns,
  loadAlertItems,
  loadPeople,
  optOutsFor,
  sentLedger,
  setAlertSwitch,
  setMyAlert,
} from "../lib/mcp-alerts-store";

const db = (c: Context<Env>) => c.var.DB;
type Ctx = { get: (k: string) => unknown; set: (k: string, v: unknown) => void };
const uid = (c: Context<Env>): string => String((c as unknown as Ctx).get("userId") ?? "");
const role = (c: Context<Env>): string => String((c as unknown as Ctx).get("userRole") ?? "").toUpperCase();

/** Every permission the alert rules ask about (module reads + the money unlocks). */
const PERMS = [
  ...new Set([
    ...ALERT_TYPES.map((t) => `${t.resource}:read`),
    "payroll:read", "payslips:read", "cost-ledger:read", "product-costing:read", "accounting:read", "product-pricing:read", "revenue-figures:read",
  ]),
];

/** The person's answers to PERMS, looked up AS them (role or their own permission list), then the context is restored. */
async function permsAs(c: Context<Env>, p: Pick<Recipient, "userId" | "role" | "orgId">): Promise<(perm: string) => boolean> {
  const ctx = c as unknown as Ctx;
  const saved = { userId: ctx.get("userId"), userRole: ctx.get("userRole"), orgId: ctx.get("orgId") };
  ctx.set("userId", p.userId);
  ctx.set("userRole", p.role);
  if (p.orgId) ctx.set("orgId", p.orgId);
  try {
    const ans = await Promise.all(PERMS.map((x) => hasPermission(c, x.split(":")[0], x.split(":")[1])));
    const got = new Map(PERMS.map((x, i) => [x, ans[i]]));
    return (q: string) => got.get(q) === true;
  } finally {
    ctx.set("userId", saved.userId);
    ctx.set("userRole", saved.userRole);
    ctx.set("orgId", saved.orgId);
  }
}

const enabledSet = (sw: Record<AlertType, boolean>): Set<AlertType> => new Set((Object.keys(sw) as AlertType[]).filter((k) => sw[k]));

export type RunResult = { ran: boolean; reason?: string; day: string; items?: number; people?: number; sent?: number; deferred?: number; duplicates?: number; hiddenFromPerson?: number; problems?: string[] };

/** The daily run. Idempotent per Malaysia day; dryRun writes nothing (not even the claim). */
export async function runDailyAlerts(c: Context<Env>, opts: { now?: Date; dryRun?: boolean } = {}): Promise<RunResult> {
  const now = opts.now ?? new Date();
  const { day, hour } = mytDay(now);
  if (!opts.dryRun && hour < ALERTS_CONFIG.runFromHourMyt) return { ran: false, reason: "before run hour", day };
  const enabled = enabledSet(await alertSwitches(db(c)));
  if (!enabled.size) return { ran: false, reason: "no alert type switched on", day };
  if (!opts.dryRun && !(await claimRun(db(c), day))) return { ran: false, reason: "already ran today", day };
  const people = await loadPeople(db(c));
  const { items, problems } = await loadAlertItems(db(c), enabled, day, now.getTime(), people);
  const candidates = routeAlerts(items, { enabled, optOuts: await allOptOuts(db(c)), people });
  const byPerson = new Map<string, Candidate[]>();
  for (const k of candidates) byPerson.set(k.userId, [...(byPerson.get(k.userId) ?? []), k]);
  const ledger = await sentLedger(db(c), day);
  let sent = 0;
  let deferred = 0;
  let duplicates = 0;
  let hidden = 0;
  for (const [userId, list] of byPerson) {
    const person = people.get(userId) as Recipient;
    try {
      const can = await permsAs(c, person);
      const shown = list.map((k) => scopeAlert(k.item, person, can)).filter((a): a is ScopedAlert => !!a);
      hidden += list.length - shown.length;
      const pick = pickToSend(userId, shown, ledger.last, ledger.today.get(userId) ?? 0);
      duplicates += pick.duplicate;
      deferred += pick.deferred;
      if (!opts.dryRun) sent += await deliverAlerts(db(c), person, pick.send, pick.deferred, day);
      else sent += pick.send.length;
    } catch (e) {
      problems.push(`person ${userId.slice(0, 8)}: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`);
    }
  }
  const out: RunResult = { ran: true, day, items: items.length, people: byPerson.size, sent, deferred, duplicates, hiddenFromPerson: hidden, problems };
  if (!opts.dryRun) {
    await finishRun(db(c), day, byPerson.size, sent, [`items ${items.length}`, `deferred ${deferred}`, `duplicates ${duplicates}`, `not visible ${hidden}`, ...problems].join("; ")).catch(() => {});
  }
  return out;
}
type Candidate = ReturnType<typeof routeAlerts>[number];

// ── /api/internal/mcp-alerts ────────────────────────────────────────────────

export const internal = new Hono<Env>();

internal.post("/run", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) return c.json({ ok: false, error: "service unavailable" }, 503);
  if (!(await constantTimeEqual(c.req.header("x-cron-secret") || "", expected))) return c.json({ ok: false, error: "forbidden" }, 403);
  const r = await runDailyAlerts(c, { dryRun: c.req.query("dryRun") === "1" });
  return c.json({ ok: true, ...r });
});

// ── /api/mcp-admin/alerts (session) ─────────────────────────────────────────

export const settings = new Hono<Env>();

settings.get("/", async (c) => {
  const me = uid(c);
  if (!me) return c.json({ success: false, error: "Unauthorized" }, 401);
  const isSuperAdmin = role(c) === "SUPER_ADMIN";
  const [sw, mine] = await Promise.all([alertSwitches(db(c)), optOutsFor(db(c), me)]);
  return c.json({
    success: true,
    data: {
      isSuperAdmin,
      types: ALERT_TYPES.map((t) => ({ key: t.key, name: t.name, to: t.to, on: sw[t.key], mine: !mine.has(t.key) })),
      rules: alertRulesForDisplay(),
      runs: isSuperAdmin ? await lastRuns(db(c), 7) : [],
    },
  });
});

settings.put("/me", async (c) => {
  const me = uid(c);
  if (!me) return c.json({ success: false, error: "Unauthorized" }, 401);
  const p = parseSwitchInput(await c.req.json().catch(() => null));
  if (!p.ok) return c.json({ success: false, error: p.error }, 400);
  await setMyAlert(db(c), me, p.type, p.on);
  await emitAudit(c, { resource: "ai-connector", resourceId: `alert:${p.type}:${me}`, action: "update", after: { myAlert: p.type, on: p.on } });
  return c.json({ success: true, data: { type: p.type, mine: p.on } });
});

settings.put("/admin", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const p = parseSwitchInput(await c.req.json().catch(() => null));
  if (!p.ok) return c.json({ success: false, error: p.error }, 400);
  const before = await alertSwitches(db(c));
  const after = await setAlertSwitch(db(c), p.type, p.on);
  await emitAudit(c, { resource: "ai-connector", resourceId: `alert-type:${p.type}`, action: "update", before: { on: before[p.type] }, after: { on: after[p.type] } });
  return c.json({ success: true, data: { type: p.type, on: after[p.type] } });
});

// ── my_alerts (MCP tool, read-only) ─────────────────────────────────────────

export const MY_ALERTS_TOOL = {
  name: "my_alerts",
  title: "My alerts (quick answer)",
  description:
    "The alerts Hookka has for THIS person right now, in ONE call: their overdue sales orders (salesperson), late purchase orders and stock below minimum (purchaser), invoices unpaid 30+ days (salesperson / finance) and service cases past their target (case owner) — only the types a Super Admin switched on, only what the person may read, money hidden when they may not see it. Read-only.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

/** The my_alerts answer for the person on the context (the connector's identity). Live, not from the send log. */
export async function myAlertsAnswer(c: Context<Env>, origin: string): Promise<Record<string, unknown>> {
  const me = uid(c);
  const now = new Date();
  const { day } = mytDay(now);
  const sw = await alertSwitches(db(c));
  const enabled = enabledSet(sw);
  if (!enabled.size) return { alerts: [], note: "Alerts are switched off for the company (a Super Admin turns them on in Settings › AI Connector › AI permissions › Alerts)." };
  const people = await loadPeople(db(c));
  const person = people.get(me) ?? { userId: me, role: role(c), orgId: null, name: "", active: true };
  // Narrowed in SQL to the person's own org; then to what they are responsible for.
  const { items, problems } = await loadAlertItems(db(c), enabled, day, now.getTime(), people, orgOf(person));
  const mine = items.filter((i) => i.to.includes(me));
  const can = await permsAs(c, person);
  const shown = mine.map((i) => scopeAlert(i, person, can)).filter((a): a is ScopedAlert => !!a).sort((a, b) => b.days - a.days);
  const off = await optOutsFor(db(c), me);
  const ledger = await sentLedger(db(c), day);
  const byType: Record<string, number> = {};
  for (const a of shown) byType[a.type] = (byType[a.type] ?? 0) + 1;
  return {
    today: day,
    count: shown.length,
    byType,
    alerts: shown.slice(0, 50).map((a) => {
      const t = alertText(a);
      return { type: a.type, title: t.title, detail: t.message, url: `${origin}${a.link}`, notified: ledger.last.has(`${me}|${a.type}|${a.id}`), ...(off.has(a.type) ? { youTurnedThisTypeOff: true } : {}) };
    }),
    ...(shown.length > 50 ? { more: shown.length - 50 } : {}),
    switchedOffForCompany: ALERT_TYPES.filter((t) => !sw[t.key]).map((t) => t.name),
    ...(off.size ? { youTurnedOff: ALERT_TYPES.filter((t) => off.has(t.key)).map((t) => t.name), howToTurnOn: "Settings › AI Connector › Connect › My alerts" } : {}),
    ...(problems.length ? { couldNotRead: problems } : {}),
    note: "Only what this person is responsible for and may read. Amounts they may not see show as \"hidden (no access)\".",
  };
}
