// ---------------------------------------------------------------------------
// pi-linked-grns-auto-receipt.test.mjs — GET /api/purchase-invoices/:id lists the GRN a
// PI-first receipt made ("grn-pi-<piId>", pi-auto-grn.ts) in linkedGRNs.
//
// That GRN never sets purchase_invoices.grn_id; the link is on the PI line
// (grn_item_id). linkedGRNs read only grn_id, so the PI's Document Lineage said
// "no GRN" while the PO and the GRN pages showed the link.
//
// The REAL handler runs over an in-memory stand-in that answers the one grns
// query by its bound values. It does NOT prove Postgres accepts the SQL.
// ---------------------------------------------------------------------------
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import piApp from "../src/api/routes/purchase-invoices.ts";

const T = {
  purchase_invoices: [{ id: "pi-1", piNo: "PI-1", status: "CONFIRMED", purchaseOrderId: "po-1", grn_id: null, amountSen: 1000 }],
  purchase_invoice_items: [{ id: 7, pi_id: "pi-1", grn_item_id: "1258", qty: 1, unit_price_sen: 1000, line_type: "STOCKED" }],
  grn_items: [{ id: 1258, grnId: "grn-other" }],
  grns: [
    { id: "grn-other", grnNumber: "GRN-2", status: "POSTED", receiveDate: "2026-11-01", totalAmount: 1000 },
    { id: "grn-pi-pi-1", grnNumber: "GRN-1", status: "POSTED", receiveDate: "2026-11-01", totalAmount: 1000 },
    { id: "grn-unrelated", grnNumber: "GRN-3", status: "POSTED", receiveDate: "2026-11-01", totalAmount: 1 },
  ],
};

const db = {
  prepare(sql) {
    const s = sql.replace(/\s+/g, " ");
    let p = [];
    const rows = () => {
      if (/FROM purchase_invoices WHERE id = \?/i.test(s)) return T.purchase_invoices.filter((r) => r.id === p[0]);
      if (/FROM grns WHERE id = \? OR id = 'grn-pi-' \|\| CAST\(\? AS TEXT\) OR id IN/i.test(s)) {
        const [grnId, autoPi, piId] = p;
        const autoId = `grn-pi-${autoPi}`;
        const viaLines = T.purchase_invoice_items
          .filter((l) => l.pi_id === piId)
          .flatMap((l) => T.grn_items.filter((gi) => String(gi.id) === l.grn_item_id).map((gi) => gi.grnId));
        return T.grns.filter((g) => g.id === grnId || g.id === autoId || viaLines.includes(g.id));
      }
      return []; // items, payments, migrations: not under test
    };
    const st = {
      bind: (...a) => { p = a; return st; },
      first: async () => rows()[0] ?? null,
      all: async () => ({ results: rows() }),
      run: async () => ({ success: true, meta: { changes: 0 } }),
    };
    return st;
  },
  batch: async () => [],
};

test("a PI with no grn_id lists the GRN its lines consumed and its own auto-receipt", async () => {
  const root = new Hono();
  root.use("*", async (c, next) => { c.set("DB", db); c.set("userRole", "SUPER_ADMIN"); c.set("userId", "u1"); c.set("orgId", "org-1"); await next(); });
  root.route("/", piApp);
  const res = await root.request("/pi-1");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.linkedGRNs.map((g) => g.id).sort(), ["grn-other", "grn-pi-pi-1"]);
});
