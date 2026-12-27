// ---------------------------------------------------------------------------
// m-one-phone-version.test.mjs — every function has ONE phone version (owner
// 2026-12-27: "Why do I have two phone versions, this will cause problems").
// The phone screens of the Dashboard, Payment Vouchers, Planning, Production
// Orders and AI approvals do the work themselves, with the computer page's own
// calls; no button leads to a second version. Made-up data only.
// ---------------------------------------------------------------------------
import { readFileSync, readdirSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { byDepartment, byWorker, finishedByDay, finishedWork, ofWorker, sumMinutes, UNASSIGNED, waitingWork } from "../src/lib/planning-work.ts";
import { DECIDE_CHUNK, decideProposals, dueDatePatches, saveDueDates } from "../src/lib/planning-actions.ts";
import { newPvForm, pvActions, pvBody, pvFormBlockers, pvFormFromRow } from "../src/pages/m/lib/pv-mobile.ts";
import { landedCostBody, shipmentBody } from "../src/lib/grn-shipment.ts";
import { phoneScreenFor } from "../src/pages/m/lib/phone-screens.ts";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { changedLeadTimes } = await import("../src/pages/m/lib/planning-forms.ts");
const { confirmCustomerSpec, grnLandedCostSpec } = await import("../src/pages/m/config/forms.ts");

const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
/** Runs `work` with fetch answered by `answer(url, init, n)`; returns the calls. */
async function withFetch(answer, work) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : null });
    return answer(String(url), init, calls.length);
  };
  try {
    await work();
  } finally {
    globalThis.fetch = real;
  }
  return calls;
}

// ---- one way in ----------------------------------------------------------------
test("the only buttons to a full page are the ones whose work is not on the phone", () => {
  const found = [];
  for (const rel of readdirSync("src/pages/m", { recursive: true })) {
    if (!/\.tsx$/.test(rel) || /FullPageButton\.tsx$/.test(rel)) continue;
    for (const m of read(join("src/pages/m", rel)).matchAll(/<FullPageButton to=(\{[^}]*\}|"[^"]*")/g)) found.push(m[1]);
  }
  assert.deepEqual(found.sort(), ['"/m/logistics"', '"/production/orders"', '{dn ? "/invoices/debit-notes" : "/invoices/credit-notes"}']);
  assert.doesNotMatch(read("src/pages/m/nav.ts"), /Production Orders \(all\)/);
});

test("the old addresses still open the phone screen; a link to pay named bills opens the page with that form", () => {
  assert.equal(phoneScreenFor("/planning", ""), "/m/planning");
  assert.equal(phoneScreenFor("/production", ""), "/m/production");
  assert.equal(phoneScreenFor("/accounting", "?tab=payments"), "/m/finance/vouchers");
  assert.equal(phoneScreenFor("/accounting", "?tab=payments&pay=x1"), null);
});

// ---- planning --------------------------------------------------------------------
const card = (id, o = {}) => ({ id, departmentCode: "FAB_CUT", status: "WAITING", dueDate: "2026-03-10", completedDate: null, estMinutes: 30, actualMinutes: null, wipQty: 1, ...o });
const ORDERS = [
  { id: "p1", status: "IN_PROGRESS", itemCategory: "SOFA", jobCards: [
    card("a", { status: "COMPLETED", completedDate: "2026-03-02", actualMinutes: 50, pic1Id: "w1", pic1Name: "One", pic2Id: "w2", pic2Name: "Two" }),
    card("b", { status: "TRANSFERRED", completedDate: "2026-03-03" }),
    card("c"),
    card("d", { status: "CANCELLED" }),
  ] },
  { id: "p2", status: "PENDING", itemCategory: "BEDFRAME", jobCards: [card("e", { dueDate: "2026-02-01" }), card("f", { dueDate: "2026-04-01" }), card("g", { dueDate: null })] },
  { id: "p3", status: "COMPLETED", itemCategory: "SOFA", jobCards: [card("h")] },
];

test("planning: finished and waiting work, by day, department and worker", () => {
  const done = finishedWork(ORDERS, "2026-03-01", "2026-03-31");
  assert.deepEqual(done.map((w) => [w.jc.id, w.minutes]), [["a", 50], ["b", 30]], "actual minutes, else the estimate");
  assert.deepEqual([...finishedByDay(ORDERS, ["2026-03-01", "2026-03-02", "2026-03-03"])], [["2026-03-01", 0], ["2026-03-02", 50], ["2026-03-03", 30]]);
  assert.deepEqual(waitingWork(ORDERS, "2026-03-31").map((w) => w.jc.id), ["c", "e"], "late included; done, cancelled, undated and later ones are not");
  assert.deepEqual(byDepartment(done).get("FAB_CUT"), { sofa: 80, bf: 0, other: 0, total: 80 });
  const workers = byWorker(done);
  assert.deepEqual(workers.map((w) => [w.workerId, w.totalMinutes]), [[UNASSIGNED, 30], ["w1", 25], ["w2", 25]]);
  assert.equal(workers.reduce((s, w) => s + w.totalMinutes, 0), sumMinutes(done), "two people on one card share it");
  assert.deepEqual(ofWorker(done, "w2").map((w) => w.jc.id), ["a"]);
});

test("planning: a large approval goes in groups and never drops one silently", async () => {
  const ids = Array.from({ length: DECIDE_CHUNK + 5 }, (_, i) => `x${i}`);
  let done = 0;
  const calls = await withFetch((_u, init) => reply({ success: true, data: { approved: JSON.parse(init.body).ids.length } }), async () => { done = await decideProposals("approve", ids); });
  assert.deepEqual(calls.map((c) => c.body.ids.length), [DECIDE_CHUNK, 5]);
  assert.equal(done, ids.length);
  await withFetch(() => reply({ success: true, data: { approved: 1, dropped: 1 } }), () => assert.rejects(decideProposals("approve", ["a", "b"]), /Only 1 of 2/));
});

test("planning: a due date for many orders is the date only, in the chosen department", async () => {
  const orders = [{ id: "p1", jobCards: [{ id: "a", departmentCode: "FAB_CUT" }, { id: "b", departmentCode: "PACKING" }, { departmentCode: "PACKING" }] }];
  assert.deepEqual(dueDatePatches(orders, "PACKING", "2026-03-09"), [{ poId: "p1", jobCardId: "b", dueDate: "2026-03-09" }]);
  assert.equal(dueDatePatches(orders, "ALL", "2026-03-09").length, 2);
  await withFetch(() => reply({ results: [{ success: true }, { success: false, error: "no" }] }), async () => assert.equal((await saveDueDates([])).failed.length, 1));
  await withFetch(() => reply({ missingPermission: "x" }, 403), () => assert.rejects(saveDueDates([]), /permission/));
  // An answer that cannot be read is never shown as saved.
  await withFetch(() => new Response("<html>", { status: 200 }), () => assert.rejects(saveDueDates([]), /could not be read/));
});

test("planning: only the lead times that were changed are sent", () => {
  const view = { rows: [{ code: "FAB_CUT", dept: "Fab Cut", days: 3 }, { code: "PACKING", dept: "Packing", days: 1 }], buffer: 2 };
  const same = { FAB_CUT: 3, PACKING: 1, HOOKKA_DD: 2 };
  assert.deepEqual(changedLeadTimes(view, "SOFA", { ...same, FAB_CUT: 5 }).SOFA, { FAB_CUT: 5 });
});

test("the computer's Planning page and the phone use the same calculation and the same saves", () => {
  const desk = read("src/pages/planning/index.tsx");
  assert.match(desk, /from "@\/lib\/planning-work"/);
  assert.match(desk, /from "@\/lib\/planning-actions"/);
  assert.doesNotMatch(desk, /\/api\/planning\/proposals\/(approve|reject|generate)/);
});

// ---- payment vouchers ----------------------------------------------------------
test("a transfer can be made and edited on the phone, with the body the computer sends", () => {
  const f = { ...newPvForm("TRANSFER", "2026-03-04", "310-0001"), transfer: { to: "310-0002", amount: "12.50" }, description: "Top up" };
  assert.deepEqual(pvBody(f, true), { date: "2026-03-04", description: "Top up", reference: "", notes: "", kind: "TRANSFER", payFrom: "310-0001", transferTo: "310-0002", amountSen: 1250, saveAs: "draft" });
  assert.deepEqual(pvFormBlockers(f), []);
  assert.match(pvFormBlockers({ ...f, transfer: { to: "310-0001", amount: "5" } }).join(), /two different/);
  assert.match(pvFormBlockers({ ...f, transfer: { to: "310-0002", amount: "0" } }).join(), /above zero/);
  const back = pvFormFromRow({ pvKind: "TRANSFER", date: "2026-03-04", payFrom: "310-0001", totalSen: 1250, lines: [{ accountCode: "310-0002", amountSen: 1250 }] });
  assert.equal(back.transfer.to, "310-0002");
  assert.equal(pvBody(back, false).amountSen, 1250);
});

test("a copy of a voucher takes today's date and leaves the reference and the bill behind", () => {
  const row = { pvKind: "EXPENSE", date: "2026-01-01", payee: "Example Co", description: "Rent", reference: "TT1", billNo: "B1", payFrom: "310-0001", lines: [{ accountCode: "900-0001", amountSen: 100 }] };
  const c = newPvForm("EXPENSE", "2026-03-04", "", row);
  assert.deepEqual([c.date, c.payee, c.reference, c.billNo, c.payFrom, c.lines.length], ["2026-03-04", "Example Co", "", "", "310-0001", 1]);
});

test("a checked voucher can remind its approver", () => {
  assert.ok(pvActions({ status: "DRAFT", approvalState: "CHECKED", pvKind: "EXPENSE" }).menu.includes("REMIND"));
  assert.ok(!pvActions({ status: "DRAFT", approvalState: "PREPARED", pvKind: "EXPENSE" }).menu.includes("REMIND"));
});

// ---- the small jumps -----------------------------------------------------------
test("goods receipt: the landed cost is one sum for the computer and the phone, the arrival state goes along unchanged", async () => {
  assert.deepEqual(landedCostBody("ARRIVED", 10000, { shipping_cost_sen: 500, customs_duty_sen: 250, exchange_rate: "", currency: "" }), {
    arrival_state: "ARRIVED", shipping_cost_sen: 500, customs_duty_sen: 250, currency: null, landed_cost_sen: 10750,
  });
  assert.equal(shipmentBody("IN_TRANSIT", { carrier_name: "" }).carrier_name, null);
  assert.match(read("src/pages/procurement/grn-detail.tsx"), /landedCostBody\(grn\.arrival_state, grn\.totalAmount, landedEdit\)/);
  const spec = grnLandedCostSpec({ id: "g1", arrival_state: "ARRIVED", totalAmount: 10000 }, () => {});
  const calls = await withFetch(() => reply({ success: true }), async () => assert.equal((await spec.submit({ ...spec.initial, shipping_cost_sen: 300 })).ok, true));
  assert.deepEqual(calls.map((c) => [c.method, c.url, c.body.landed_cost_sen]), [["PUT", "/api/grn/g1/arrival", 10300]]);
});

test("confirming a potential customer promotes the same account and marks its lead won", async () => {
  const spec = confirmCustomerSpec({ name: "Example Co", creditTerms: "NET30" }, "c1");
  const calls = await withFetch(
    (url) => reply(url.startsWith("/api/sales-leads?") ? { success: true, total: 600, data: url.includes("offset=500") ? [{ id: "l9", customer_id: "c1", stage: "QUOTED" }] : [{ id: "l1", customer_id: "c2" }] } : { success: true }),
    async () => assert.deepEqual(await spec.submit({ ...spec.initial, code: "300-E001" }), { ok: true }),
  );
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    "PUT /api/customers/c1", "GET /api/sales-leads?limit=500&offset=0", "GET /api/sales-leads?limit=500&offset=500", "POST /api/sales-leads/l9/convert",
  ]);
  assert.equal(calls[0].body.customerStage, "CONFIRMED");
  assert.deepEqual(calls[3].body, { customerId: "c1" });
});

test("the planning selection bar takes taps itself, not the card under it", () => {
  // The dock around it lets taps through (pointerEvents none), so the bar must switch them on again.
  assert.match(read("src/pages/m/screens/planning/ui.tsx"), /function SelectBar[\s\S]*?<ResponsiveActionDock[^>]*>\s*<div style=\{\{ pointerEvents: "auto"/);
});
