// ---------------------------------------------------------------------------
// mcp-switch-plan.ts — Settings › AI Connector › AI permissions (owner
// 2026-12-16 redesign). One list of rows the page shows and sets in ONE call:
//
//   • every catalog module (lib/mcp-change.ts): Off / Normal / + High-risk,
//     which is exactly the existing pair of switches (High implies Normal);
//   • three rows for the older named actions, folded into the list:
//       "@mail-reply"     Mail Center replies  → write-action mail_reply
//       "@notes"          Notes & tags         → write-action note
//       "@meetings-email" Meetings & email     → MEETINGS_EMAIL_KEY (default ON)
//     and "Approve purchase orders" (po_approval) is no row and no switch of
//     its own: mcp-actions.ts derives it from Purchase orders + High-risk.
//
// Presets: Read-only (all Off), Everyday (all Normal), Full access (High where
// a module has high-risk changes, Normal elsewhere). No tier or permission
// semantics change here: these are the same switches, written together.
// ---------------------------------------------------------------------------
import { catalogModules, moduleSwitchKey, moduleSwitches } from "./mcp-change";
import { ACTIONS_SWITCH_KEY, MEETINGS_EMAIL_KEY, actionsEnabled, meetingsEmailEnabled, writeActionSwitches, writeSwitchKey } from "./mcp-actions";

type Db = D1Database;

export type Level = "off" | "normal" | "high";
export type Preset = "read" | "everyday" | "full";
export type SwitchSet = { module: string; normal: boolean; high: boolean };
export type PlanRow = { module: string; label: string; group: string; normal: number; high: number; hasHigh: boolean; level: Level; help: string };

/** The PO module whose High-risk also carries "Approve purchase orders". */
export const PO_MODULE = "purchase-orders";

export const PSEUDO_ROWS: Record<string, { label: string; group: string; help: string; key: string }> = {
  "@mail-reply": { label: "Mail Center replies", group: "Email & meetings", help: "Reply in an existing Mail Center thread from the person's own mailbox.", key: writeSwitchKey("mail_reply") },
  "@meetings-email": { label: "Meetings & email", group: "Email & meetings", help: "Book a meeting or send an email as the person.", key: MEETINGS_EMAIL_KEY },
  "@notes": { label: "Notes & tags", group: "Other", help: "Add a dated note to a purchase order or a service case.", key: writeSwitchKey("note") },
};

/** Page groups, in order. A module not listed lands in "Other". */
export const MODULE_GROUPS: [string, string[]][] = [
  ["Sales", ["sales-orders", "sales-leads", "customers", "customer-crm", "customer-maintenance", "customer-products", "consignment-notes", "consignment-orders", "consignments", "invoices", "e-invoices", "credit-notes", "debit-notes", "price-history", "party-aliases"]],
  ["Delivery & service", ["delivery-orders", "delivery-returns", "delivery-agent", "drivers", "lorries", "three-pl-drivers", "three-pl-state-rates", "three-pl-vehicles", "packing-lists", "cn-packing-lists", "goods-in-transit", "fg-units", "service-cases", "service-orders"]],
  ["Production", ["production", "production-orders", "work-orders", "order-pieces", "production-leadtimes", "planning", "scheduling", "mrp", "wip-times", "cnc-cut-list", "cnc-templates", "bom", "bom-master-templates", "component-boms", "sofa-combos", "products", "product-costing", "fabrics", "fabric-tracking", "raw-materials", "qc-inspections", "qc-pending", "qc-templates", "outsource-issues", "outsource-piece", "rd-projects", "rd-team-members"]],
  ["Purchasing & stock", ["purchase-orders", "purchase-invoices", "purchase-returns", "grn", "three-way-match", "suppliers", "supplier-materials", "scan-po", "scan-supplier", "inventory", "stock-adjustments", "stock-allocations", "stock-count", "stock-value", "warehouse"]],
  ["Finance", ["accounting", "payments", "supplier-payments", "cash-flow", "fx", "scan-finance", "forecasts", "employee-advances", "reports"]],
  ["People & HR", ["workers", "attendance", "leaves", "payroll", "payroll-hour-deductions", "payslips", "pay-rules", "worker-penalties", "working-hour-entries", "departments", "org-chart", "equipment", "maintenance-config", "maintenance-logs"]],
  ["Email & meetings", ["mail-center", "meetings", "announcements", "notifications", "@mail-reply", "@meetings-email"]],
  ["Admin & system", ["admin", "users", "user-permissions", "organisations", "kv-config", "datagrid-layouts", "dashboard", "kpi", "agents", "it-support", "presence", "files", "doc-import", "sheets-sync", "mdm", "scan-queue"]],
  ["Other", ["@notes"]],
];
const GROUP_OF = new Map<string, string>(MODULE_GROUPS.flatMap(([g, ms]) => ms.map((m) => [m, g] as [string, string])));
export const groupFor = (module: string): string => GROUP_OF.get(module) ?? "Other";

export const niceModuleName = (m: string): string => m.replace(/-/g, " ").replace(/^\w/, (x) => x.toUpperCase());

export function levelOf(normal: boolean, high: boolean): Level {
  return normal ? (high ? "high" : "normal") : "off";
}

/** Every row the page can set: the catalog modules and the three named-action rows. */
export function planModules(): { module: string; normal: number; high: number }[] {
  return [...catalogModules(), ...Object.keys(PSEUDO_ROWS).map((m) => ({ module: m, normal: 1, high: 0 }))];
}

/** A preset as the full list of switches it sets. */
export function presetSwitches(preset: Preset, modules = planModules()): SwitchSet[] {
  return modules.map((m) => ({
    module: m.module,
    normal: preset !== "read",
    high: preset === "full" && m.high > 0,
  }));
}

/** Which preset the rows match, or "custom". */
export function currentPreset(rows: { hasHigh: boolean; level: Level }[]): Preset | "custom" {
  if (rows.every((r) => r.level === "off")) return "read";
  if (rows.every((r) => r.level === "normal")) return "everyday";
  if (rows.every((r) => r.level === (r.hasHigh ? "high" : "normal"))) return "full";
  return "custom";
}

/** The rows as they stand now, grouped and labelled, in page order. */
export async function readPlan(db: Db): Promise<{ rows: PlanRow[]; preset: Preset | "custom"; main: boolean }> {
  const [mods, wa, meet, main] = await Promise.all([moduleSwitches(db), writeActionSwitches(db), meetingsEmailEnabled(db), actionsEnabled(db)]);
  const pseudoOn: Record<string, boolean> = { "@mail-reply": wa.mail_reply, "@notes": wa.note, "@meetings-email": meet };
  const order = new Map<string, number>(MODULE_GROUPS.map(([g], i) => [g, i]));
  const rows = planModules()
    .map((m): PlanRow => {
      const p = PSEUDO_ROWS[m.module];
      const sw = p ? { on: pseudoOn[m.module], high: false } : (mods[m.module] ?? { on: false, high: false });
      return {
        module: m.module,
        label: p ? p.label : niceModuleName(m.module),
        group: groupFor(m.module),
        normal: m.normal,
        high: m.high,
        hasHigh: m.high > 0,
        level: levelOf(sw.on, sw.on && sw.high),
        help: p ? p.help : m.module === PO_MODULE ? `${m.normal} normal · ${m.high} high-risk changes · high-risk also approves POs` : `${m.normal} normal · ${m.high} high-risk changes`,
      };
    })
    .sort((a, b) => (order.get(a.group) ?? 99) - (order.get(b.group) ?? 99) || a.label.localeCompare(b.label));
  return { rows, preset: currentPreset(rows), main };
}

export type SwitchChange = { key: string; label: string; from: boolean; to: boolean };

/** More than every row the page has. */
export const SWITCH_LIST_LIMIT = 200;

/** Check a list from the page: known rows only, High only where the row has it. High implies Normal. */
export function validateSwitchList(list: unknown): { ok: true; list: SwitchSet[] } | { ok: false; error: string } {
  if (!Array.isArray(list) || list.length === 0) return { ok: false, error: "switches must be a non-empty list of {module, normal, high}" };
  if (list.length > SWITCH_LIST_LIMIT) return { ok: false, error: `At most ${SWITCH_LIST_LIMIT} modules in one go. Nothing was changed.` };
  const known = new Map(planModules().map((m) => [m.module, m]));
  const seen = new Set<string>();
  const out: SwitchSet[] = [];
  for (const raw of list) {
    const r = (raw ?? {}) as { module?: unknown; normal?: unknown; high?: unknown };
    const m = typeof r.module === "string" ? known.get(r.module) : undefined;
    if (!m) return { ok: false, error: `unknown module: ${String(r.module)}` };
    if (seen.has(m.module)) return { ok: false, error: `module listed twice: ${m.module}` };
    seen.add(m.module);
    if (typeof r.normal !== "boolean" || typeof r.high !== "boolean") return { ok: false, error: `${m.module}: normal and high must be true / false` };
    if (r.high && !m.high) return { ok: false, error: `${m.module} has no high-risk changes` };
    out.push({ module: m.module, normal: r.normal || r.high, high: r.high });
  }
  return { ok: true, list: out };
}

/**
 * Write a list of switches (and optionally the main switch) in ONE transaction
 * (db.batch). Only what actually changes is written. `auditFor` builds one
 * audit statement per change that goes into the SAME batch (switches and their
 * audit rows land together or not at all). "Approve purchase orders" needs no
 * write: it follows Purchase orders + High-risk (mcp-actions.ts).
 */
export async function applySwitchList(db: Db, list: SwitchSet[], by: string, main?: boolean, auditFor?: (ch: SwitchChange) => Promise<D1PreparedStatement | null>): Promise<SwitchChange[]> {
  const [mods, wa, meet, mainNow] = await Promise.all([moduleSwitches(db), writeActionSwitches(db), meetingsEmailEnabled(db), actionsEnabled(db)]);
  const changes: SwitchChange[] = [];
  const want = (key: string, label: string, from: boolean, to: boolean) => {
    if (from !== to) changes.push({ key, label, from, to });
  };
  const pseudoNow: Record<string, boolean> = { "@mail-reply": wa.mail_reply, "@notes": wa.note, "@meetings-email": meet };
  for (const r of list) {
    const p = PSEUDO_ROWS[r.module];
    if (p) {
      want(p.key, p.label, pseudoNow[r.module], r.normal);
      continue;
    }
    const cur = mods[r.module] ?? { on: false, high: false };
    want(moduleSwitchKey(r.module, false), niceModuleName(r.module), cur.on, r.normal);
    want(moduleSwitchKey(r.module, true), `${niceModuleName(r.module)} (high-risk)`, cur.high, r.high);
  }
  if (typeof main === "boolean") want(ACTIONS_SWITCH_KEY, "Allow AI to make changes (main switch)", mainNow, main);
  if (!changes.length) return changes;
  const at = new Date().toISOString();
  const stmts = changes.map((ch) =>
    db
      .prepare(
        `INSERT INTO kv_config (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(ch.key, JSON.stringify({ enabled: ch.to, by, at }), at),
  );
  if (auditFor) for (const ch of changes) {
    const a = await auditFor(ch);
    if (a) stmts.push(a);
  }
  await db.batch(stmts);
  return changes;
}
