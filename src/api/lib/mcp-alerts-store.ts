// ---------------------------------------------------------------------------
// mcp-alerts-store.ts — storage + loaders for PR D (proactive alerts to the
// person responsible). The rules live in mcp-alerts.ts (pure).
//
//   kv_config['mcp_alert_types']  the Super Admin's switch per alert type
//                                 ({"so_overdue": true, …}; missing = OFF).
//   mcp_alert_prefs               one row per person + type they set
//                                 themselves (off = 1: they turned it off).
//   mcp_alert_sent                the dedupe ledger: per person + type + item,
//                                 the fingerprint (type|id|status) last alerted,
//                                 the Malaysia day and the notification id.
//   mcp_alert_runs                one row per Malaysia day the run started
//                                 (INSERT … ON CONFLICT DO NOTHING RETURNING
//                                 = the claim, so a double heartbeat cannot
//                                 run it twice) + its counts. Never a body.
//
// Loaders are READ-ONLY SELECTs. Every new table is snake_case and
// self-applies (CREATE TABLE IF NOT EXISTS) before its first use: migrations do
// not auto-apply on deploy. Rows are read dual-keyed (camel ?? snake): the
// Postgres adapter folds some names back to camelCase.
// ---------------------------------------------------------------------------
import { memoizeSelfApply } from "./self-apply";
import { randomToken } from "./mcp-store";
import { loadServiceSla } from "./dashboard-service-sla";
import { ensureNotificationsUserColumn } from "../routes/it-support";
import { DEFAULT_ORG_ID } from "./tenant";
import {
  ALERT_TYPE_KEYS,
  ALERTS_CONFIG,
  FINANCE_ROLES,
  PURCHASER_ROLES,
  SALES_COVER_ROLES,
  SALES_DESK_ROLES,
  SERVICE_DESK_ROLES,
  addDaysIso,
  alertText,
  daysBetween,
  isAlertType,
  overflowText,
  parseSwitches,
  type AlertItem,
  type AlertSwitches,
  type AlertType,
  type Recipient,
  type ScopedAlert,
  DEFAULT_ORG,
  orgOf,
} from "./mcp-alerts";

type Db = D1Database;
type Row = Record<string, unknown>;

export const ALERT_SWITCHES_KEY = "mcp_alert_types";

let _ready: Promise<void> | null = null;

export function ensureAlertTables(db: Db): Promise<void> {
  return memoizeSelfApply(() => _ready, (p) => { _ready = p; }, async () => {
    const stmts = [
      `CREATE TABLE IF NOT EXISTS mcp_alert_prefs (
         user_id    TEXT NOT NULL,
         alert_type TEXT NOT NULL,
         off        INTEGER NOT NULL DEFAULT 0,
         updated_at TEXT NOT NULL,
         PRIMARY KEY (user_id, alert_type)
       )`,
      `CREATE TABLE IF NOT EXISTS mcp_alert_sent (
         user_id         TEXT NOT NULL,
         alert_type      TEXT NOT NULL,
         item_id         TEXT NOT NULL,
         fingerprint     TEXT NOT NULL,
         day             TEXT NOT NULL,
         notification_id TEXT,
         created_at      TEXT NOT NULL,
         PRIMARY KEY (user_id, alert_type, item_id)
       )`,
      `CREATE INDEX IF NOT EXISTS mcp_alert_sent_day_idx ON mcp_alert_sent (user_id, day)`,
      `CREATE TABLE IF NOT EXISTS mcp_alert_runs (
         day         TEXT PRIMARY KEY,
         started_at  TEXT NOT NULL,
         finished_at TEXT,
         people      INTEGER,
         sent        INTEGER,
         note        TEXT
       )`,
    ];
    for (const s of stmts) await db.prepare(s).run();
  });
}

export function _resetAlertStoreForTests(): void {
  _ready = null;
}

const s = (r: Row, ...k: string[]): string => {
  for (const x of k) if (r[x] !== undefined && r[x] !== null && r[x] !== "") return String(r[x]);
  return "";
};
const num = (r: Row, ...k: string[]): number => {
  const v = Number(s(r, ...k));
  return Number.isFinite(v) ? v : 0;
};

// ── switches + opt-outs ─────────────────────────────────────────────────────

export async function alertSwitches(db: Db): Promise<AlertSwitches> {
  const r = await db.prepare("SELECT value FROM kv_config WHERE key = ?").bind(ALERT_SWITCHES_KEY).first<Row>().catch(() => null);
  return parseSwitches(r ? r.value : null);
}

export async function setAlertSwitch(db: Db, type: AlertType, on: boolean): Promise<AlertSwitches> {
  const cur = await alertSwitches(db);
  const next = { ...cur, [type]: on };
  await db
    .prepare(
      `INSERT INTO kv_config (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(ALERT_SWITCHES_KEY, JSON.stringify(next), new Date().toISOString())
    .run();
  return next;
}

export async function optOutsFor(db: Db, userId: string): Promise<Set<AlertType>> {
  await ensureAlertTables(db);
  const r = await db.prepare("SELECT alert_type FROM mcp_alert_prefs WHERE user_id = ? AND off = 1").bind(userId).all<Row>();
  return new Set((r.results ?? []).map((x) => s(x, "alert_type", "alertType")).filter(isAlertType));
}

export async function allOptOuts(db: Db): Promise<Map<string, Set<AlertType>>> {
  await ensureAlertTables(db);
  const r = await db.prepare("SELECT user_id, alert_type FROM mcp_alert_prefs WHERE off = 1").all<Row>();
  const out = new Map<string, Set<AlertType>>();
  for (const x of r.results ?? []) {
    const t = s(x, "alert_type", "alertType");
    if (!isAlertType(t)) continue;
    const u = s(x, "user_id", "userId");
    const set = out.get(u) ?? new Set<AlertType>();
    set.add(t);
    out.set(u, set);
  }
  return out;
}

/** on = the person WANTS the alert. An upsert of their own preference row; nothing is deleted. */
export async function setMyAlert(db: Db, userId: string, type: AlertType, on: boolean): Promise<void> {
  await ensureAlertTables(db);
  await db
    .prepare(
      `INSERT INTO mcp_alert_prefs (user_id, alert_type, off, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, alert_type) DO UPDATE SET off = excluded.off, updated_at = excluded.updated_at`,
    )
    .bind(userId, type, on ? 0 : 1, new Date().toISOString())
    .run();
}

// ── people ──────────────────────────────────────────────────────────────────

export async function loadPeople(db: Db): Promise<Map<string, Recipient>> {
  const r = await db.prepare("SELECT id, role, orgId, displayName, email, isActive FROM users").all<Row>();
  const out = new Map<string, Recipient>();
  for (const u of r.results ?? []) {
    const id = s(u, "id");
    if (!id) continue;
    const active = s(u, "isActive", "is_active", "isactive");
    out.set(id, {
      userId: id,
      role: s(u, "role").toUpperCase(),
      orgId: s(u, "orgId", "org_id", "orgid") || null,
      name: s(u, "displayName", "display_name", "displayname", "email") || id,
      active: active === "1" || active === "true" || active === "t",
    });
  }
  return out;
}

/** Active people with one of these roles IN THIS ORG (the role fallback never crosses tenants). */
const idsWithRole = (people: ReadonlyMap<string, Recipient>, roles: readonly string[], org: string): string[] =>
  [...people.values()].filter((p) => p.active && roles.includes(p.role) && orgOf(p) === org).map((p) => p.userId);
/** Is this a person who can be told: a known, active account of this org. */
const canBeTold = (people: ReadonlyMap<string, Recipient>, id: string, org: string): boolean => {
  const p = people.get(id);
  return !!p && p.active && orgOf(p) === org;
};
const rowOrg = (r: Row): string => s(r, "orgId", "org_id", "orgid") || DEFAULT_ORG;
/** "AND org_id = ?" when the caller narrows to one org (my_alerts), else nothing. */
const orgSql = (org: string | null) => (org ? " AND org_id = ?" : "");
const orgBind = (org: string | null) => (org ? [org] : []);

// ── loaders (read-only) ─────────────────────────────────────────────────────

const CHUNK = 300;
async function inChunks(ids: string[], run: (chunk: string[], ph: string) => Promise<Row[]>): Promise<Row[]> {
  const out: Row[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    out.push(...(await run(chunk, chunk.map(() => "?").join(", "))));
  }
  return out;
}

/** customer id → assigned salesperson user id (only assigned customers). */
async function customerOwners(db: Db, customerIds: string[]): Promise<Map<string, string>> {
  const uniq = [...new Set(customerIds.filter(Boolean))];
  const rows = await inChunks(uniq, async (chunk, ph) =>
    (await db.prepare(`SELECT id, salesperson_user_id FROM customers WHERE id IN (${ph})`).bind(...chunk).all<Row>()).results ?? [],
  );
  const out = new Map<string, string>();
  for (const r of rows) {
    const owner = s(r, "salespersonUserId", "salesperson_user_id").trim();
    if (owner) out.set(s(r, "id"), owner);
  }
  return out;
}

export async function loadSoOverdue(db: Db, today: string, people: ReadonlyMap<string, Recipient>, org: string | null = null): Promise<AlertItem[]> {
  const r = await db
    .prepare(
      `SELECT id, org_id, company_so_id, company_so, customer_id, customer_name, status, hookka_expected_dd, total_sen
         FROM sales_orders
        WHERE hookka_expected_dd IS NOT NULL AND hookka_expected_dd <> '' AND hookka_expected_dd < ?
          AND (status IS NULL OR status NOT IN ('DELIVERED','INVOICED','CLOSED','CANCELLED','DRAFT'))${orgSql(org)}
        ORDER BY hookka_expected_dd ASC
        LIMIT ${ALERTS_CONFIG.maxItemsPerType}`,
    )
    .bind(today, ...orgBind(org))
    .all<Row>();
  const rows = r.results ?? [];
  const owners = await customerOwners(db, rows.map((x) => s(x, "customerId", "customer_id")));
  return rows.map((x) => {
    const id = s(x, "id");
    const cust = s(x, "customerId", "customer_id");
    const owner = owners.get(cust) ?? "";
    const due = s(x, "hookkaExpectedDD", "hookka_expected_dd").slice(0, 10);
    return {
      type: "so_overdue" as const,
      id,
      orgId: rowOrg(x),
      ref: s(x, "companySOId", "company_so_id", "companySO", "company_so") || id,
      status: s(x, "status") || "OPEN",
      customerId: cust,
      customerOwnerId: owner,
      party: s(x, "customerName", "customer_name"),
      days: daysBetween(due, today),
      amountSen: num(x, "totalSen", "total_sen"),
      detail: `expected ${due}`,
      link: `/sales/${encodeURIComponent(id)}`,
      to: canBeTold(people, owner, rowOrg(x)) ? [owner] : idsWithRole(people, owner ? SALES_COVER_ROLES : SALES_DESK_ROLES, rowOrg(x)),
    };
  });
}

export async function loadPoLate(db: Db, today: string, people: ReadonlyMap<string, Recipient>, org: string | null = null): Promise<AlertItem[]> {
  const r = await db
    .prepare(
      `SELECT id, org_id, po_no, supplier_name, status, expected_date, total_sen
         FROM purchase_orders
        WHERE expected_date IS NOT NULL AND expected_date <> '' AND expected_date < ?
          AND status IN ('SUBMITTED','CONFIRMED','PARTIAL_RECEIVED')${orgSql(org)}
        ORDER BY expected_date ASC
        LIMIT ${ALERTS_CONFIG.maxItemsPerType}`,
    )
    .bind(today, ...orgBind(org))
    .all<Row>();
  const rows = r.results ?? [];
  // The purchaser = whoever raised the PO (its create in the audit trail).
  const creators = new Map<string, string>();
  const audit = await inChunks(rows.map((x) => s(x, "id")), async (chunk, ph) =>
    (
      await db
        .prepare(`SELECT resource_id, actor_user_id FROM audit_events WHERE resource = 'purchase-orders' AND action = 'create' AND resource_id IN (${ph})`)
        .bind(...chunk)
        .all<Row>()
        .catch(() => ({ results: [] as Row[] }))
    ).results ?? [],
  );
  for (const a of audit) {
    const actor = s(a, "actorUserId", "actor_user_id");
    if (actor) creators.set(s(a, "resourceId", "resource_id"), actor);
  }
  return rows.map((x) => {
    const id = s(x, "id");
    const o = rowOrg(x);
    const due = s(x, "expectedDate", "expected_date").slice(0, 10);
    const creator = creators.get(id);
    const cp = creator ? people.get(creator) : undefined;
    const to = cp && cp.active && orgOf(cp) === o ? [cp.userId] : idsWithRole(people, PURCHASER_ROLES, o);
    return {
      type: "po_late" as const,
      id,
      orgId: o,
      ref: s(x, "poNo", "po_no") || id,
      status: s(x, "status"),
      customerId: "",
      customerOwnerId: "",
      party: s(x, "supplierName", "supplier_name"),
      days: daysBetween(due, today),
      amountSen: num(x, "totalSen", "total_sen"),
      detail: `expected ${due}`,
      link: `/procurement/${encodeURIComponent(id)}`,
      to,
    };
  });
}

export async function loadStockLow(db: Db, people: ReadonlyMap<string, Recipient>, org: string | null = null): Promise<AlertItem[]> {
  const r = await db
    .prepare(
      `SELECT id, org_id, item_code, description, balance_qty, min_stock, base_uom
         FROM raw_materials
        WHERE COALESCE(min_stock, 0) > 0 AND COALESCE(balance_qty, 0) < min_stock
          AND (status IS NULL OR status = 'ACTIVE')${orgSql(org)}
        ORDER BY item_code ASC
        LIMIT ${ALERTS_CONFIG.maxItemsPerType}`,
    )
    .bind(...orgBind(org))
    .all<Row>();
  return (r.results ?? []).map((x) => {
    const id = s(x, "id");
    const o = rowOrg(x);
    const bal = num(x, "balanceQty", "balance_qty");
    const min = num(x, "minStock", "min_stock");
    const uom = s(x, "baseUom", "base_uom");
    return {
      type: "stock_low" as const,
      id,
      orgId: o,
      ref: s(x, "itemCode", "item_code") || id,
      status: "BELOW_MIN",
      customerId: "",
      customerOwnerId: "",
      party: s(x, "description"),
      days: Math.max(0, Math.ceil(min - bal)),
      amountSen: null,
      detail: `on hand ${bal}${uom ? ` ${uom}` : ""}, minimum ${min}`,
      link: `/inventory?search=${encodeURIComponent(s(x, "itemCode", "item_code"))}`,
      to: idsWithRole(people, PURCHASER_ROLES, o),
    };
  });
}

export async function loadArUnpaid(db: Db, today: string, people: ReadonlyMap<string, Recipient>, org: string | null = null): Promise<AlertItem[]> {
  const cutoff = addDaysIso(today, -ALERTS_CONFIG.arUnpaidDays);
  const r = await db
    .prepare(
      `SELECT id, org_id, invoice_no, customer_id, customer_name, status, invoice_date, total_sen, paid_amount
         FROM invoices
        WHERE status IN ('SENT','OVERDUE','PARTIAL_PAID')
          AND invoice_date IS NOT NULL AND invoice_date <> '' AND invoice_date <= ?${orgSql(org)}
        ORDER BY invoice_date ASC
        LIMIT ${ALERTS_CONFIG.maxItemsPerType}`,
    )
    .bind(cutoff, ...orgBind(org))
    .all<Row>();
  const rows = (r.results ?? []).filter((x) => num(x, "totalSen", "total_sen") - num(x, "paidAmount", "paid_amount") > 0);
  const owners = await customerOwners(db, rows.map((x) => s(x, "customerId", "customer_id")));
  return rows.map((x) => {
    const id = s(x, "id");
    const o = rowOrg(x);
    const cust = s(x, "customerId", "customer_id");
    const owner = owners.get(cust) ?? "";
    const date = s(x, "invoiceDate", "invoice_date").slice(0, 10);
    return {
      type: "ar_unpaid" as const,
      id,
      orgId: o,
      ref: s(x, "invoiceNo", "invoice_no") || id,
      status: s(x, "status"),
      customerId: cust,
      customerOwnerId: owner,
      party: s(x, "customerName", "customer_name"),
      days: daysBetween(date, today),
      amountSen: num(x, "totalSen", "total_sen") - num(x, "paidAmount", "paid_amount"),
      detail: `invoiced ${date}`,
      link: `/invoices/${encodeURIComponent(id)}`,
      to: [...new Set([...(owner ? [owner] : []), ...idsWithRole(people, FINANCE_ROLES, o)])],
    };
  });
}

export async function loadServiceOverdue(db: Db, nowMs: number, people: ReadonlyMap<string, Recipient>, org: string | null = null): Promise<AlertItem[]> {
  const sla = (await loadServiceSla(db, nowMs)).filter((r) => r.overdue > 0).slice(0, ALERTS_CONFIG.maxItemsPerType);
  if (!sla.length) return [];
  const extra = await inChunks(sla.map((r) => r.id), async (chunk, ph) =>
    (await db.prepare(`SELECT id, org_id, created_by, customer_id FROM service_cases WHERE id IN (${ph})`).bind(...chunk).all<Row>()).results ?? [],
  );
  const byId = new Map(extra.map((x) => [s(x, "id"), x]));
  const owners = await customerOwners(db, extra.map((x) => s(x, "customerId", "customer_id")));
  const out = sla.map((c) => {
    const x = byId.get(c.id) ?? {};
    const caseOwner = s(x, "createdBy", "created_by");
    const cust = s(x, "customerId", "customer_id");
    return {
      type: "svc_overdue" as const,
      id: c.id,
      orgId: rowOrg(x),
      ref: c.caseNo || c.id,
      // The stage is the status here: moving to the next stage is a change worth a new alert.
      status: c.stage,
      customerId: cust,
      customerOwnerId: owners.get(cust) ?? "",
      party: c.customerName ?? "",
      days: c.overdue,
      amountSen: null,
      detail: `${c.stage} for ${c.inStage} days (target ${c.target})`,
      link: `/service-cases/${encodeURIComponent(c.id)}`,
      to: canBeTold(people, caseOwner, rowOrg(x)) ? [caseOwner] : idsWithRole(people, SERVICE_DESK_ROLES, rowOrg(x)),
    };
  });
  return org ? out.filter((i) => i.orgId === org) : out;
}

/** Every item of the switched-on types. A loader that fails is reported, not fatal. */
export async function loadAlertItems(
  db: Db,
  types: ReadonlySet<AlertType>,
  today: string,
  nowMs: number,
  people: ReadonlyMap<string, Recipient>,
  org: string | null = null,
): Promise<{ items: AlertItem[]; problems: string[] }> {
  const items: AlertItem[] = [];
  const problems: string[] = [];
  const run = async (t: AlertType, fn: () => Promise<AlertItem[]>) => {
    if (!types.has(t)) return;
    try {
      items.push(...(await fn()));
    } catch (e) {
      problems.push(`${t}: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`);
    }
  };
  await run("so_overdue", () => loadSoOverdue(db, today, people, org));
  await run("po_late", () => loadPoLate(db, today, people, org));
  await run("stock_low", () => loadStockLow(db, people, org));
  await run("ar_unpaid", () => loadArUnpaid(db, today, people, org));
  await run("svc_overdue", () => loadServiceOverdue(db, nowMs, people, org));
  return { items, problems };
}

// ── dedupe ledger + delivery ────────────────────────────────────────────────

/** sentKey → fingerprint last alerted, and how many alerts each person got today. */
export async function sentLedger(db: Db, day: string): Promise<{ last: Map<string, string>; today: Map<string, number> }> {
  await ensureAlertTables(db);
  const r = await db.prepare("SELECT user_id, alert_type, item_id, fingerprint, day FROM mcp_alert_sent").all<Row>();
  const last = new Map<string, string>();
  const today = new Map<string, number>();
  for (const x of r.results ?? []) {
    const u = s(x, "user_id", "userId");
    last.set(`${u}|${s(x, "alert_type", "alertType")}|${s(x, "item_id", "itemId")}`, s(x, "fingerprint"));
    if (s(x, "day") === day) today.set(u, (today.get(u) ?? 0) + 1);
  }
  return { last, today };
}

/** Claim today's run. false = it already ran (or is running) today. */
export async function claimRun(db: Db, day: string): Promise<boolean> {
  await ensureAlertTables(db);
  const r = await db
    .prepare("INSERT INTO mcp_alert_runs (day, started_at) VALUES (?, ?) ON CONFLICT (day) DO NOTHING RETURNING day")
    .bind(day, new Date().toISOString())
    .first<Row>();
  return !!r;
}

export async function finishRun(db: Db, day: string, people: number, sent: number, note: string): Promise<void> {
  await db
    .prepare("UPDATE mcp_alert_runs SET finished_at = ?, people = ?, sent = ?, note = ? WHERE day = ?")
    .bind(new Date().toISOString(), people, sent, note.slice(0, 500), day)
    .run();
}

export async function lastRuns(db: Db, n = 7): Promise<{ day: string; startedAt: string; finishedAt: string | null; people: number; sent: number; note: string }[]> {
  await ensureAlertTables(db);
  const r = await db.prepare(`SELECT * FROM mcp_alert_runs ORDER BY day DESC LIMIT ${Math.max(1, Math.min(30, n))}`).all<Row>();
  return (r.results ?? []).map((x) => ({
    day: s(x, "day"),
    startedAt: s(x, "started_at", "startedAt"),
    finishedAt: s(x, "finished_at", "finishedAt") || null,
    people: num(x, "people"),
    sent: num(x, "sent"),
    note: s(x, "note"),
  }));
}

/** One in-app notification per alert (+ one overflow line), and the ledger rows. Returns how many were written. */
export async function deliverAlerts(db: Db, person: Recipient, alerts: ScopedAlert[], deferred: number, day: string): Promise<number> {
  if (!alerts.length && !deferred) return 0;
  await ensureNotificationsUserColumn(db);
  await ensureAlertTables(db);
  const now = new Date().toISOString();
  const org = person.orgId || DEFAULT_ORG_ID;
  const stmts: D1PreparedStatement[] = [];
  for (const a of alerts) {
    const t = alertText(a);
    const nid = `mcpal_${randomToken(12)}`;
    stmts.push(
      db
        .prepare(
          `INSERT INTO notifications (id, type, title, message, severity, is_read, link, created_at, org_id, user_id)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
        )
        .bind(nid, t.type, t.title, t.message, t.severity, t.link, now, org, person.userId),
      db
        .prepare(
          `INSERT INTO mcp_alert_sent (user_id, alert_type, item_id, fingerprint, day, notification_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (user_id, alert_type, item_id) DO UPDATE SET fingerprint = excluded.fingerprint, day = excluded.day,
             notification_id = excluded.notification_id, created_at = excluded.created_at`,
        )
        .bind(person.userId, a.type, a.id, `${a.type}|${a.id}|${a.status}`, day, nid, now),
    );
  }
  if (deferred > 0) {
    const o = overflowText(deferred);
    stmts.push(
      db
        .prepare(
          `INSERT INTO notifications (id, type, title, message, severity, is_read, link, created_at, org_id, user_id)
           VALUES (?, 'SYSTEM', ?, ?, 'INFO', 0, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
        )
        .bind(`mcpal_${randomToken(12)}`, o.title, o.message, o.link, now, org, person.userId),
    );
  }
  await db.batch(stmts);
  return alerts.length;
}

export const ALL_TYPES: ReadonlySet<AlertType> = new Set(ALERT_TYPE_KEYS);
