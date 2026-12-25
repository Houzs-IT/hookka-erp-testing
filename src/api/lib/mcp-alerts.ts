// ---------------------------------------------------------------------------
// mcp-alerts.ts — PR D: proactive alerts to the person responsible.
// PURE: no database, no network. The store (mcp-alerts-store.ts) loads the
// items and the people; the route (routes/mcp-alerts.ts) runs it once a day.
//
//   Five alert types, each switched on by a Super Admin (AI permissions ›
//   Alerts, default OFF), each one a person can turn off for themselves
//   (Connect › My alerts):
//     so_overdue   open sales order past its Hookka expected date → the
//                  customer's salesperson
//     po_late      PO sent to the supplier, past its expected date → the
//                  person who raised it (else every Procurement user)
//     stock_low    raw material below its minimum → Procurement users
//     ar_unpaid    invoice unpaid 30+ days after its date → the customer's
//                  salesperson AND Finance users
//     svc_overdue  open service case past its stage target → the person who
//                  opened it (the case owner)
//
//   routeAlerts    item × responsible person → one candidate, dropped when the
//                  type is off, the person opted out, or is not active.
//   scopeAlert     the person must hold read on the item's module; a
//                  customer-scoped role (SALES) never gets another
//                  salesperson's customer; money goes through makeRedactor
//                  and prints "hidden (no access)" when the person may not
//                  see it.
//   pickToSend     dedupe (same item + same status already alerted → skip,
//                  a changed status alerts again) and the per-person daily cap.
//   alertText      the in-app notification's title / message / link.
//
// Delivery is ONLY the Hookka in-app notification (and the my_alerts tool):
// no email, no WhatsApp, nothing leaves the company.
// ---------------------------------------------------------------------------
import { makeRedactor } from "./mcp-access";
import { HIDDEN_MONEY } from "./mcp-masked-money";
import { SCOPED_ROLES } from "./customer-scope";

export type AlertType = "so_overdue" | "po_late" | "stock_low" | "ar_unpaid" | "svc_overdue";

export type AlertTypeDef = {
  key: AlertType;
  name: string;
  /** Who it goes to, in words (the settings card). */
  to: string;
  /** The ERP resource the person must be able to read. */
  resource: string;
  /** notifications.type (its CHECK allows ORDER / PRODUCTION / INVENTORY / DELIVERY / QUALITY / FINANCE / SYSTEM). */
  notificationType: "ORDER" | "INVENTORY" | "FINANCE" | "QUALITY";
};

export const ALERT_TYPES: readonly AlertTypeDef[] = [
  { key: "so_overdue", name: "Sales orders overdue", to: "the salesperson", resource: "sales-orders", notificationType: "ORDER" },
  { key: "po_late", name: "Purchase orders late from supplier", to: "the purchaser", resource: "purchase-orders", notificationType: "INVENTORY" },
  { key: "stock_low", name: "Stock below minimum", to: "the purchaser", resource: "raw-materials", notificationType: "INVENTORY" },
  { key: "ar_unpaid", name: "Invoices unpaid 30+ days", to: "the salesperson and finance", resource: "invoices", notificationType: "FINANCE" },
  { key: "svc_overdue", name: "Service case past its due time", to: "the case owner", resource: "service-cases", notificationType: "QUALITY" },
];

export const ALERT_TYPE_KEYS: readonly AlertType[] = ALERT_TYPES.map((t) => t.key);
export const isAlertType = (v: unknown): v is AlertType => typeof v === "string" && (ALERT_TYPE_KEYS as readonly string[]).includes(v);
export const alertTypeDef = (k: AlertType): AlertTypeDef => ALERT_TYPES.find((t) => t.key === k) as AlertTypeDef;

/** The ONE place the numbers live (shown read-only on the settings card). */
export const ALERTS_CONFIG = {
  /** The daily run starts on the first 30-minute heartbeat at or after this Malaysia hour. */
  runFromHourMyt: 8,
  /** At most this many alert notifications per person per Malaysia day; the rest wait for tomorrow. */
  maxPerPersonPerDay: 10,
  /** An invoice alerts once it is this many days past its invoice date and still unpaid. */
  arUnpaidDays: 30,
  /** Rows read per type per run (oldest / most late first). */
  maxItemsPerType: 500,
} as const;

/** Roles that receive the "purchaser" and "finance" alerts when no named person owns the item. */
export const PURCHASER_ROLES = ["PROCUREMENT"] as const;
export const FINANCE_ROLES = ["FINANCE"] as const;
/** Overdue orders of a customer with no salesperson. There is no sales lead role, so the sales team. */
export const SALES_DESK_ROLES = ["SALES"] as const;
/** The same when the named salesperson is switched off: Sales cannot open another salesperson's customer, Office can. */
export const SALES_COVER_ROLES = ["OFFICE"] as const;
/** Overdue service cases with no active owner: QA works the service cases. */
export const SERVICE_DESK_ROLES = ["QA"] as const;

/** One thing to alert about, already loaded, with the people responsible for it. */
export type AlertItem = {
  type: AlertType;
  /** The row id. */
  id: string;
  /** The tenant the row belongs to (org_id). A person is only ever shown items of their own org. */
  orgId: string;
  /** Document number / item code, as people know it. */
  ref: string;
  /** Status part of the dedupe fingerprint: the same item alerts again only when this changes. */
  status: string;
  /** Customer of the item (customer-scope check); "" when it has none. */
  customerId: string;
  /** The salesperson the customer is assigned to; "" when unassigned. */
  customerOwnerId: string;
  /** Short words: customer / supplier / item description. */
  party: string;
  /** Days late / overdue / unpaid; for stock the quantity short. */
  days: number;
  /** Money of the item in sen (whole value / outstanding), or null when it has none. */
  amountSen: number | null;
  /** Extra short detail ("expected 2026-12-10", "on hand 3 of min 10"). */
  detail: string;
  /** App path, e.g. /sales/abc. */
  link: string;
  /** User ids responsible for it (salesperson, purchaser, finance, case owner). */
  to: string[];
};

export type Recipient = { userId: string; role: string; orgId: string | null; name: string; active: boolean };

export type Candidate = { userId: string; item: AlertItem };

/** Item × responsible person, minus types switched off, people who opted out and inactive / unknown accounts. */
export function routeAlerts(
  items: readonly AlertItem[],
  opts: { enabled: ReadonlySet<AlertType>; optOuts: ReadonlyMap<string, ReadonlySet<AlertType>>; people: ReadonlyMap<string, Recipient> },
): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!opts.enabled.has(item.type)) continue;
    for (const userId of item.to) {
      if (!userId) continue;
      const p = opts.people.get(userId);
      if (!p || !p.active) continue;
      if (orgOf(p) !== item.orgId) continue;
      if (opts.optOuts.get(userId)?.has(item.type)) continue;
      const k = `${userId}|${item.type}|${item.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ userId, item });
    }
  }
  return out;
}

/** The org a person belongs to (no org on the account = the default org, as everywhere in the ERP). */
export const orgOf = (p: Pick<Recipient, "orgId">): string => p.orgId || DEFAULT_ORG;
export const DEFAULT_ORG = "hookka";

/** A shown alert: what this person may see of the item. */
export type ScopedAlert = AlertItem & { amountHidden: boolean };

/**
 * What this person may see of an item, or null when they may not see it at all.
 * `can("resource:action")` answers for THIS person (their role or their own
 * permission list — the caller looks it up as them).
 */
export function scopeAlert(item: AlertItem, person: Pick<Recipient, "userId" | "role" | "orgId">, can: (perm: string) => boolean): ScopedAlert | null {
  const def = alertTypeDef(item.type);
  // Multi-tenancy: an item of another org is never shown, whatever the role.
  if (item.orgId !== orgOf(person)) return null;
  if (!can(`${def.resource}:read`)) return null;
  // Owner 2026-08-04 (lib/customer-scope.ts): a customer assigned to another
  // salesperson is hidden from a customer-scoped role.
  if (SCOPED_ROLES.has(person.role.toUpperCase()) && item.customerOwnerId && item.customerOwnerId !== person.userId) return null;
  if (item.amountSen === null) return { ...item, to: [], amountHidden: false };
  const redact = makeRedactor(can, [def.resource]);
  const { value } = redact({ amountSen: item.amountSen });
  const shown = (value as { amountSen?: unknown }).amountSen;
  const hidden = typeof shown !== "number";
  return { ...item, to: [], amountSen: hidden ? null : shown, amountHidden: hidden };
}

export const fingerprint = (item: Pick<AlertItem, "type" | "id" | "status">): string => `${item.type}|${item.id}|${item.status}`;
export const sentKey = (userId: string, item: Pick<AlertItem, "type" | "id">): string => `${userId}|${item.type}|${item.id}`;

/**
 * Dedupe + daily cap for ONE person. `lastSent` maps sentKey → the fingerprint
 * last alerted; an item alerts again only when its status changed.
 * `sentToday` = alerts this person already got today (the cap counts them).
 * Most late first.
 */
export function pickToSend(
  userId: string,
  alerts: readonly ScopedAlert[],
  lastSent: ReadonlyMap<string, string>,
  sentToday: number,
  cap: number = ALERTS_CONFIG.maxPerPersonPerDay,
): { send: ScopedAlert[]; deferred: number; duplicate: number } {
  const fresh = alerts.filter((a) => lastSent.get(sentKey(userId, a)) !== fingerprint(a));
  const sorted = [...fresh].sort((a, b) => b.days - a.days || a.ref.localeCompare(b.ref));
  const room = Math.max(0, cap - sentToday);
  return { send: sorted.slice(0, room), deferred: Math.max(0, sorted.length - room), duplicate: alerts.length - fresh.length };
}

const rmText = (sen: number): string => `RM ${(sen / 100).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The money words for one alert: the amount, "hidden (no access)", or nothing. */
export function moneyWords(a: Pick<ScopedAlert, "amountSen" | "amountHidden">): string {
  if (a.amountHidden) return `RM ${HIDDEN_MONEY}`;
  return a.amountSen === null ? "" : rmText(a.amountSen);
}

/** The in-app notification for one alert. Plain English (the UI is English). */
export function alertText(a: ScopedAlert): { title: string; message: string; link: string; severity: "WARNING" | "CRITICAL"; type: AlertTypeDef["notificationType"] } {
  const def = alertTypeDef(a.type);
  const d = a.days;
  const days = `${d} day${d === 1 ? "" : "s"}`;
  const title =
    a.type === "so_overdue" ? `Sales order ${a.ref} is ${days} overdue`
    : a.type === "po_late" ? `PO ${a.ref} is ${days} late from the supplier`
    : a.type === "stock_low" ? `${a.ref} is below its minimum stock`
    : a.type === "ar_unpaid" ? `Invoice ${a.ref} unpaid for ${days}`
    : `Service case ${a.ref} is ${days} past its target`;
  const message = [a.party, moneyWords(a), a.detail].filter(Boolean).join(" · ");
  const severity = a.type === "stock_low" ? "WARNING" : d >= 30 ? "CRITICAL" : "WARNING";
  return { title: title.slice(0, 200), message: message.slice(0, 500), link: a.link, severity, type: def.notificationType };
}

/** The overflow line when the cap held some back. */
export function overflowText(deferred: number): { title: string; message: string; link: string } {
  return {
    title: `${deferred} more alert${deferred === 1 ? "" : "s"} for tomorrow`,
    message: `You reached today's limit of ${ALERTS_CONFIG.maxPerPersonPerDay} alerts. Ask Claude "my alerts" to see them all now.`,
    link: "/settings/ai-connector#ai-connect",
  };
}

// ── switches ────────────────────────────────────────────────────────────────

export type AlertSwitches = Record<AlertType, boolean>;

/** Stored JSON → every type on/off. Anything unreadable is OFF (default). */
export function parseSwitches(raw: unknown): AlertSwitches {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = null;
    }
  }
  const o = obj && typeof obj === "object" && !Array.isArray(obj) ? (obj as Record<string, unknown>) : {};
  const out = {} as AlertSwitches;
  for (const k of ALERT_TYPE_KEYS) out[k] = o[k] === true;
  return out;
}

/** A PUT body {type, on} → the change, or an error. */
export function parseSwitchInput(body: unknown): { ok: true; type: AlertType; on: boolean } | { ok: false; error: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (!isAlertType(b.type)) return { ok: false, error: `type must be one of ${ALERT_TYPE_KEYS.join(", ")}` };
  if (typeof b.on !== "boolean") return { ok: false, error: "on must be true or false" };
  return { ok: true, type: b.type, on: b.on };
}

// ── time (Malaysia, UTC+8) ──────────────────────────────────────────────────

export function mytDay(now: Date = new Date()): { day: string; hour: number } {
  const m = new Date(now.getTime() + 8 * 3600 * 1000);
  return { day: m.toISOString().slice(0, 10), hour: m.getUTCHours() };
}

export function addDaysIso(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Whole days from `from` (YYYY-MM-DD…) to `to` (YYYY-MM-DD); 0 when unreadable. */
export function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${String(from).slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, Math.round((b - a) / 86400000));
}

/** The settings card's read-only numbers. */
export function alertRulesForDisplay(): { label: string; value: string }[] {
  return [
    { label: "Runs", value: `Once a day, from ${String(ALERTS_CONFIG.runFromHourMyt).padStart(2, "0")}:00 Malaysia time` },
    { label: "Limit", value: `${ALERTS_CONFIG.maxPerPersonPerDay} alerts per person per day` },
    { label: "Repeats", value: "The same item alerts again only when its status changes" },
    { label: "Invoices", value: `Unpaid ${ALERTS_CONFIG.arUnpaidDays}+ days after the invoice date` },
    { label: "Delivered by", value: "Hookka notifications (the bell) and Claude's my_alerts — never email or WhatsApp" },
  ];
}
