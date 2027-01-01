// ---------------------------------------------------------------------------
// Customer Maintenance — per-customer snapshot of the master variants config.
//
// The master Maintenance config (Divan Heights, Total Heights, Gaps, Leg
// Heights, Specials, Sofa Sizes / Leg Heights / Specials, Fabrics) lives in
// kv_config['variants-config'], a customer's own prices in
// kv_config['variants-config:<customerId>'] (read and written through
// /api/kv-config/:key). A master change never moves a customer's price: see
// lib/own-option-prices.ts, which runs before every one.
//
//   POST /api/customer-maintenance/:customerId/copy-from-master
//     Gives the customer every master option it has no price for yet, at the
//     master's price, dated list included. What it already has stays.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Env } from "../worker";
import { requirePermission } from "../lib/rbac";
import { keepCustomerOptionPrices } from "../lib/own-option-prices";

const app = new Hono<Env>();

const MASTER_KEY = "variants-config";

// POST /:customerId/copy-from-master
app.post("/:customerId/copy-from-master", async (c) => {
  // Snapshotting is a write to a customer-scoped config blob. Reuse the same
  // permission gate the underlying kv_config PUT enforces.
  const denied = await requirePermission(c, "users", "update");
  if (denied) return denied;

  const customerId = c.req.param("customerId").trim();
  if (!customerId) {
    return c.json({ success: false, error: "customerId is required" }, 400);
  }

  // Confirm the customer exists so we don't seed orphan keys.
  const cust = await c.var.DB.prepare(
    "SELECT id FROM customers WHERE id = ?",
  )
    .bind(customerId)
    .first<{ id: string }>();
  if (!cust) {
    return c.json({ success: false, error: "Customer not found" }, 404);
  }

  // Read master.
  const masterRow = await c.var.DB.prepare(
    "SELECT value FROM kv_config WHERE key = ?",
  )
    .bind(MASTER_KEY)
    .first<{ value: string }>();
  if (!masterRow) {
    return c.json(
      { success: false, error: "Master variants-config not set yet" },
      404,
    );
  }

  // Validate master payload — we want a valid JSON blob to copy. If master
  // is corrupt, refuse the snapshot rather than propagate garbage.
  try {
    JSON.parse(masterRow.value);
  } catch {
    return c.json(
      { success: false, error: "Master variants-config is malformed JSON" },
      500,
    );
  }

  // Only what the customer lacks: a price it already has is never replaced.
  const added = await keepCustomerOptionPrices(c.var.DB, customerId);
  return c.json({
    success: true,
    data: { customerId, key: `variants-config:${customerId}`, copiedAt: new Date().toISOString(), added: added > 0 },
  });
});

export default app;
