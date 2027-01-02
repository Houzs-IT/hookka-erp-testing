// ---------------------------------------------------------------------------
// D1-backed generic key/value config store.
//
// Backs the last remaining business-data localStorage keys that weren't worth
// their own relational table (small settings blobs read/written as whole
// JSON).
//
//   GET /api/kv-config/:key  -> { success, data: <parsed JSON> | null }
//   PUT /api/kv-config/:key  -> upsert, body is the raw JSON payload
//
// Values are stored stringified in TEXT so the UI can round-trip any shape.
// Today only "variants-config" is persisted here.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Env } from "../worker";
import { requirePermission, hasPermission } from "../lib/rbac";
import { denyForeignCustomerWrite } from "../lib/customer-scope";
import { viaConnector } from "../lib/audit";
import { keepCustomerOptionPrices } from "../lib/own-option-prices";
import { optionPriceMoves } from "../../lib/variants-config-merge";
import { deepMerge, linesDropError } from "../lib/keep-lines";
import { clearAutoDocksOnOtDays } from "../lib/attendance-deduct";
import { parsePublicHolidays } from "../../lib/leave-entitlement";

const app = new Hono<Env>();

type Row = {
  key: string;
  value: string;
  updatedAt: string;
};

// GET /api/kv-config/:key
/** Recursively zero any surcharge amount, leaving the option itself intact. */
export const PRICE_KEYS: ReadonlySet<string> = new Set(["priceSen", "surchargeSen", "amountSen", "price", "surcharge"]);

export function blankSurcharges(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(blankSurcharges);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = PRICE_KEYS.has(k) && typeof val === "number" ? 0 : blankSurcharges(val);
    }
    return out;
  }
  return v;
}

/** The AI connector's own switches (lib/mcp-actions.ts, lib/mcp-change.ts) — never written through PUT /:key. */
const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function isMcpSwitchKey(key: string): boolean {
  return /^mcp[_.:-]/i.test(key.trim());
}

/** Master Maintenance blob or a customer's copy of it (`variants-config:<id>`). */
export function isVariantsConfigKey(key: string): boolean {
  return key === "variants-config" || key.startsWith("variants-config:");
}

// Finance figures kept in kv_config must not be readable by every login
// (owner 2026-11-17 「全部员工都可以看到的」 → restrict): the Board Report copy
// (payroll, profit, cash), its notes, the Forecast P&L and Cash Flow forecast
// inputs, and the P&L opening balances. Each key needs the same permission as
// the page that shows it; every other key keeps its open read.
export const GATED_KEYS: { test: (key: string) => boolean; resource: string }[] = [
  { test: (k) => k.startsWith("board_report_"), resource: "accounting" },
  { test: (k) => k.startsWith("pnl_"), resource: "accounting" },
  { test: (k) => k === "forecast_pnl" || k.startsWith("cashflow_forecast_"), resource: "forecasts" },
  // Worker names, used by the job-card completion import.
  { test: (k) => k === "import_worker_aliases", resource: "users" },
];

app.get("/:key", async (c) => {
  const key = c.req.param("key");
  const gate = GATED_KEYS.find((g) => g.test(key));
  if (gate) {
    const denied = await requirePermission(c, gate.resource, "read");
    if (denied) return denied;
  }
  if (key.startsWith("variants-config:")) {
    const notMine = await denyForeignCustomerWrite(c, key.slice("variants-config:".length));
    if (notMine) return notMine;
  }
  const row = await c.var.DB.prepare(
    "SELECT key, value, updated_at FROM kv_config WHERE key = ?",
  )
    .bind(key)
    .first<Row>();

  if (!row) {
    return c.json({ success: true, data: null });
  }

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    // Malformed row — treat as missing so the UI falls back to defaults
    // rather than crashing on JSON.parse.
    return c.json({ success: true, data: null });
  }

  // `variants-config` carries the option lists AND the surcharge each option
  // adds to the selling price (Products → Maintenance). Owner 2026-08-05: R&D
  // gets the options, not what they add to the price. Blanked to 0 rather than
  // deleted — every form that renders these reads `priceSen` and would show
  // NaN, and an option that silently vanished would look like missing data.
  // The same applies to each customer's own copy, `variants-config:<customerId>`
  // (Customers → Maintenance): it carries the customer's negotiated surcharge
  // amounts and used to be served in full to every login (BUG-2026-11-30-619).
  if (isVariantsConfigKey(key) && !(await hasPermission(c, "product-pricing", "read"))) {
    parsed = blankSurcharges(parsed);
  }

  return c.json({
    success: true,
    data: parsed,
    updatedAt: row.updatedAt,
  });
});

// PUT /api/kv-config/:key  — upsert
app.put("/:key", async (c) => {
  const denied = await requirePermission(c, "users", "update");
  if (denied) return denied;
  const key = c.req.param("key");
  // The AI connector's own switches (mcp_actions_enabled, mcp_action_*,
  // mcp_module_*) live in this table. They are set through
  // /api/mcp-admin (Super Admin) only — never through the generic store.
  if (isMcpSwitchKey(key)) {
    return c.json({ success: false, error: "AI connector switches are changed in Settings → AI Connector only" }, 403);
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: "Invalid JSON" }, 400);
  }

  // An AI-connector write (an MCP token, or the person's in-app Approve of one)
  // sends only the fields it changes: deep-merged into the stored object, so
  // the other fields (a company's bank account, a COA map's other accounts, a
  // variants list's other options) are never wiped; and the result may never
  // hold fewer fields or entries than now, at any level (keep-lines.ts — the
  // AI connector never deletes; review 2026-12-15). The ERP's own screens send
  // the full blob, as before.
  let stored: unknown = null;
  if (viaConnector(c) || key === "variants-config") {
    const cur = await c.var.DB.prepare("SELECT value FROM kv_config WHERE key = ?").bind(key).first<{ value: string }>();
    try {
      stored = cur ? JSON.parse(cur.value) : null;
    } catch {
      stored = null;
    }
  }
  if (viaConnector(c)) {
    if (isPlainObject(stored) && isPlainObject(body)) body = deepMerge(stored, body);
    const lost = stored === null ? null : linesDropError(stored, body, "", { keepKeys: true });
    if (lost) return c.json({ success: false, error: `Not saved: ${lost}` }, 403);
  }

  // The company's option prices are only a reference: what every customer pays
  // today becomes the customer's own before one of them changes.
  if (key === "variants-config" && isPlainObject(stored) && optionPriceMoves(stored, isPlainObject(body) ? body : null)) {
    await keepCustomerOptionPrices(c.var.DB);
  }

  // Stringify deterministically — the client sends the full blob each time.
  const value = JSON.stringify(body);
  const now = new Date().toISOString();

  await c.var.DB.prepare(
    // `excluded.updated_at` (snake_case) — Postgres exposes the EXCLUDED
    // pseudo-table with the actual column name, and the d1-compat
    // camelCase translator doesn't follow into EXCLUDED.* refs. The old
    // `excluded.updatedAt` exploded with "column does not exist" on every
    // second save (silently — the prepared statement only fails when the
    // ON CONFLICT branch fires), so customer Maintenance / master
    // Maintenance / org letterhead all silently failed to persist edits
    // after the first write. customer-maintenance.ts:81-89 had a
    // workaround comment but the underlying typo was never fixed here.
    `INSERT INTO kv_config (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  )
    .bind(key, value, now)
    .run();

  // A date marked as a public holiday pays every hour as OT, so a short-hour dock
  // already taken for that date (people who punched out before it was marked) goes.
  // The list itself is saved: a failure here is picked up by the month settle.
  if (key === "public_holidays") {
    try {
      await clearAutoDocksOnOtDays(c.var.DB, parsePublicHolidays(value));
    } catch (err) {
      console.error("[kv-config] clearing docks on public holidays failed:", err);
    }
  }

  return c.json({ success: true, data: body, updatedAt: now });
});

export default app;
