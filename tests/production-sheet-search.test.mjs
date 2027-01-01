// Owner, 2026-12-24: an order filled from stock could not be found in the
// Packing sheet's own Search box (BUG-2026-12-24-985).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { foundByNumber, orderNumberTerm, sheetEmptyMessage, sheetHeadingNote, sheetIsWaiting, shownOrderNo } from "../src/pages/production/sheet-search.ts";
import { fetchFilteredPOs } from "../src/api/routes/production-orders/_helpers.ts";

test("only a number is asked from the server", () => {
  assert.equal(orderNumberTerm(" 2612-394 "), "2612-394");
  assert.equal(orderNumberTerm("409"), "409");
  assert.equal(orderNumberTerm("houzs"), "");
  assert.equal(orderNumberTerm("28"), "");
});

test("orders are matched on their numbers, not on the model, and not twice", () => {
  const bed = { id: "a", poNo: "SOH-2612-020-01", companySOId: "SO-2612-394", productCode: "1003(A)-(Q)" };
  const sofa = { id: "b", poNo: "SO-2601-001-01", companySOId: "SO-2601-001", productCode: "5530-1NA" };
  assert.deepEqual(foundByNumber([bed, sofa], "2612-394", new Set()).map((o) => o.id), ["a"]);
  assert.deepEqual(foundByNumber([bed, sofa], "5530", new Set()), []);
  assert.deepEqual(foundByNumber([bed], "2612-394", new Set(["a"])), []);
});

test("a bed from stock shows the customer's order number", () => {
  assert.equal(shownOrderNo({ soId: "SOH-2612-020-01", salesOrderNo: "SO-2612-394" }), "SO-2612-394");
  assert.equal(shownOrderNo({ soId: "SOH-2612-020-01", salesOrderNo: "" }), "SOH-2612-020-01");
  assert.equal(shownOrderNo({ soId: "SO-2612-394-01", salesOrderNo: "SO-2612-394" }), "SO-2612-394-01");
});

test("an empty sheet says it is searching until the answer is in", () => {
  const s = { dept: "Packing", typed: "2612-394", asked: "2612-394", loading: false, searching: false, failed: false, unread: false };
  assert.equal(sheetEmptyMessage(s), "No job cards in Packing.");
  assert.equal(sheetEmptyMessage({ ...s, searching: true }), "Searching 2612-394…");
  assert.equal(sheetEmptyMessage({ ...s, asked: "" }), "Searching 2612-394…"); // typed a moment ago
  assert.match(sheetEmptyMessage({ ...s, failed: true }), /Could not search/);
  assert.equal(sheetEmptyMessage({ ...s, typed: "houzs", asked: "", searching: true }), "No job cards in Packing.");
  assert.equal(sheetEmptyMessage({ ...s, loading: true }), "Loading Packing…");
  assert.equal(sheetEmptyMessage({ ...s, loading: true, typed: "409" }), "Loading Packing…");
  assert.equal(sheetEmptyMessage({ ...s, loading: true, unread: true }), "Could not load Packing. Reload the page.");
});

test("the sheet says loading until its rows are worked out (BUG-2026-12-25-992, -993)", () => {
  const list = [{}];
  const s = { fetching: false, pending: false, observed: true, unread: false, orders: 1, replyCount: 1, input: list, scope: "FAB_SEW", madeFrom: { input: list, scope: "FAB_SEW" } };
  assert.equal(sheetIsWaiting(s), false); // rows are for what is on screen: "No job cards" is true
  assert.equal(sheetIsWaiting({ ...s, fetching: true }), true); // new address asked, former orders still on screen
  assert.equal(sheetIsWaiting({ ...s, pending: true }), true);
  assert.equal(sheetIsWaiting({ ...s, observed: false }), true);
  assert.equal(sheetIsWaiting({ ...s, orders: 0 }), true); // reply in, not copied into orders
  assert.equal(sheetIsWaiting({ ...s, orders: 0, replyCount: 0 }), false); // really empty
  assert.equal(sheetIsWaiting({ ...s, madeFrom: null }), true); // orders in, no rows yet
  assert.equal(sheetIsWaiting({ ...s, madeFrom: { input: [], scope: "FAB_SEW" } }), true); // rows still from the former list
  assert.equal(sheetIsWaiting({ ...s, scope: "FOAM" }), true); // department changed, rows are the old one's
  assert.equal(sheetIsWaiting({ ...s, unread: true, observed: false }), false); // says "could not load" instead
});

test("the heading never says loading or not loaded above visible rows (BUG-2026-12-25-993)", () => {
  assert.equal(sheetHeadingNote({ unread: false, waiting: true, rows: 0 }), "(loading…)");
  assert.equal(sheetHeadingNote({ unread: false, waiting: true, rows: 3 }), null);
  assert.equal(sheetHeadingNote({ unread: false, waiting: false, rows: 0 }), null); // "(0 items)" is true
  assert.equal(sheetHeadingNote({ unread: true, waiting: false, rows: 0 }), "(not loaded)");
  assert.equal(sheetHeadingNote({ unread: true, waiting: false, rows: 3 }), "(not up to date)");
});

test("heading, grid and QR panel all use that decision", () => {
  const page = readFileSync(new URL("../src/pages/production/index.tsx", import.meta.url), "utf8");
  assert.match(page, /const sheetWaiting = sheetIsWaiting\(\{/);
  assert.match(page, /input: filteredOrders, scope: mode === "full" \? null : activeTab, madeFrom: rowsMadeFrom/);
  assert.match(page, /setRowsMadeFrom\(baserowsPostedRef\.current\)/);
  assert.match(page, /fetching: loading, pending: baserowsPending/);
  assert.match(page, /sheetHeadingNote\(\{ unread: sheetUnread, waiting: sheetWaiting, rows: deptRows\.length \}\) \?\?/); // heading
  assert.match(page, /loading: sheetWaiting,/); // grid
  assert.match(page, /sheetWaiting \? "Loading…" : "No job cards match the current filter\."/); // QR panel
});

test("a search on a department page reads the cards of the found orders only", async () => {
  for (const dept of ["PACKING", "FAB_CUT"]) {
    const ran = [];
    const db = {
      prepare(sql) {
        let binds = [];
        const st = {
          bind(...b) { binds = b; return st; },
          async all() {
            ran.push({ sql, binds });
            assert.equal((sql.match(/\?/g) ?? []).length, binds.length, sql);
            if (/^SELECT \* FROM production_orders WHERE/.test(sql)) return { results: [{ id: "po-1", poNo: "SOH-2612-020-01", status: "COMPLETED", quantity: 1 }] };
            if (/^SELECT id, productionOrderId, .* FROM job_cards/.test(sql)) return { results: [{ id: "jc-1", productionOrderId: "po-1", departmentCode: dept, status: "COMPLETED" }] };
            return { results: [] };
          },
          async first() { return null; },
        };
        return st;
      },
    };
    const out = await fetchFilteredPOs(db, "hookka", null, true, false, true, dept, null, null, null, false, null, null, "2612-394", 200);
    assert.deepEqual(out.map((o) => [o.id, o.jobCards.map((j) => j.id)]), [["po-1", ["jc-1"]]]);
    const cards = ran.filter((r) => /^SELECT id, productionOrderId, .* FROM job_cards/.test(r.sql));
    assert.equal(cards.length, 1);
    // The shape of the binds follows the implementation (the streamed batches
    // of HK-0225 since 25 Dec); what BUG-2026-12-25-945 guards is the
    // BEHAVIOUR: the cards are read for the found orders only, never the
    // whole table.
    assert.ok(cards[0].binds.includes("po-1"), "narrowed to the found orders");
    assert.ok(/productionOrderId IN \(/.test(cards[0].sql), "narrowed by productionOrderId");
  }
});
