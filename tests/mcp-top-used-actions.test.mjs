// ---------------------------------------------------------------------------
// mcp-top-used-actions.test.mjs — the changes people make most (90-day change
// log, 2026-12-22) that propose_change refused: the job-card Sent tick / due
// date, a DO edit without its lines, a raw material's details, the cash board
// tick, the bank month close, a supplier payment edit. Each opened only for
// the part that deletes nothing.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const actions = await import("../src/api/lib/mcp-actions.ts");
const ch = await import("../src/api/lib/mcp-change.ts");
const bulk = await import("../src/api/lib/mcp-bulk.ts");
const wa = await import("../src/api/lib/mcp-write-actions.ts");
import { fakeDb } from "./_mcp-fake-db.mjs";

const PO = () => ({ id: "pr-1", poNo: "SO-1-01", status: "PENDING", targetEndDate: "2026-12-30", jobCards: [
  { id: "jc-1", departmentCode: "UPHOLSTERY", status: "WAITING", dueDate: "2026-12-20", distributedAt: null, completedDate: null, pic1Id: null },
  { id: "jc-2", departmentCode: "PACKING", status: "WAITING", dueDate: "2026-12-21", distributedAt: null, completedDate: null, pic1Id: null },
] });

async function world() {
  const db = fakeDb();
  await actions.setActionsEnabled(db, true, "admin");
  for (const m of ["production-orders", "delivery-orders", "raw-materials", "accounting", "supplier-payments"]) for (const h of [true, false]) db.kv.set(ch.moduleSwitchKey(m, h), JSON.stringify({ enabled: true }));
  const po = PO();
  const pays = [{ paymentNo: "HPV-1", lines: [{ id: "a", purchaseInvoiceId: "pi-1", amountSen: 100 }, { id: "b", purchaseInvoiceId: "pi-2", amountSen: 50 }] }];
  const writes = [];
  const deps = {
    db, tokenId: "t1", userId: "u1", userName: "x", role: "SUPER_ADMIN", now: () => Date.parse("2026-12-22T02:00:00Z"), can: async () => true,
    read: async (path) => {
      if (path === "/api/production-orders/pr-1") return { status: 200, body: { success: true, data: structuredClone(po) } };
      if (path === "/api/delivery-orders/do-1") return { status: 200, body: { success: true, data: { id: "do-1", remarks: "", items: [{ id: "i1", productionOrderId: "pr-1" }] } } };
      if (path === "/api/raw-materials/rm-1") return { status: 200, body: { success: true, data: { id: "rm-1", itemCode: "A", minStock: 1 } } };
      if (path === "/api/supplier-payments") return { status: 200, body: { success: true, data: pays } };
      // settings read by a body key (month / worker): read before the change too
      if (path === "/api/accounting/stock-take") return { status: 200, body: { success: true, data: [{ itemGroup: "FOAM", valueSen: 50 }] } };
      if (path === "/api/outsource-piece/rates") return { status: 200, body: { success: true, data: [{ itemCode: "A", rateSen: 90 }] } };
      return { status: 404, body: {} };
    },
    write: async (id, req) => {
      writes.push(req);
      if (req.body?.jobCardId) Object.assign(po.jobCards.find((j) => j.id === req.body.jobCardId), req.body);
      return { status: 200, body: { success: true } };
    },
    auditEntry: async () => {},
  };
  const propose = (method, path, body) => wa.proposeChange(deps, "propose_change", { method, path, body });
  return { db, deps, po, writes, propose };
}
const SENT = "2026-12-22T01:00:00.000Z";

test("job card: the Sent tick and the due date are shown for that card, and sent as the page sends them", async () => {
  const w = await world();
  const p = await w.propose("PATCH", "/api/production-orders/pr-1", { jobCardId: "jc-1", distributedAt: SENT });
  assert.equal(p.ok, true, p.text);
  assert.equal(p.tier, "normal");
  assert.match(p.summary, /Upholstery sent: \(empty\) -> 22\/12\/2026/);
  const o = await wa.confirmPending(w.deps, p.confirmationId);
  assert.equal(o.ok, true, o.text);
  assert.deepEqual(w.writes[0].body, { jobCardId: "jc-1", distributedAt: SENT });
});

test("job card: changed meanwhile = refused; a completion, an unknown card or a mixed body is refused with where to go", async () => {
  const w = await world();
  const p = await w.propose("PATCH", "/api/production-orders/pr-1", { jobCardId: "jc-1", dueDate: "2026-12-24" });
  assert.equal(p.ok, true, p.text);
  w.po.jobCards[0].dueDate = "2026-12-23";
  assert.equal((await wa.confirmPending(w.deps, p.confirmationId)).status, 409);
  assert.equal(w.writes.length, 0);
  const no = async (body) => (await w.propose("PATCH", "/api/production-orders/pr-1", body)).text;
  assert.match(await no({ jobCardId: "jc-1", status: "COMPLETED" }), /needs its Completed date|send Completed date/);
  assert.match(await no({ jobCardId: "jc-1", status: "DONE" }), /status can be/);
  assert.match(await no({ jobCardId: "jc-1", completedDate: "2099-01-01" }), /future/);
  assert.match(await no({ jobCardId: "jc-9", dueDate: "2026-12-24" }), /no job card jc-9/);
  assert.match(await no({ jobCardId: "jc-1", targetEndDate: "2026-12-24" }), /only the card's own fields/);
  assert.match(await no({ jobCardId: "jc-1", distributedAt: "yes" }), /ISO time/);
  assert.match(await no({ jobCardId: "jc-1" }), /Nothing to change/);
});

test("bulk: several job cards of one production order go in one change; the same card twice does not", async () => {
  const w = await world();
  const row = (id) => ({ method: "PATCH", path: "/api/production-orders/pr-1", body: { jobCardId: id, distributedAt: SENT } });
  const ok = await wa.proposeChange(w.deps, "propose_bulk_change", { title: "sent", changes: [row("jc-1"), row("jc-2")] });
  assert.equal(ok.ok, true, ok.text);
  await wa.confirmPending(w.deps, ok.confirmationId);
  const { tokenId: _t, ...d } = w.deps;
  const a = await wa.approveInApp(d, ok.confirmationId);
  assert.equal(a.status, 200, a.text);
  assert.deepEqual(w.writes.map((x) => x.body.jobCardId), ["jc-1", "jc-2"]);
  assert.match((await wa.proposeChange(w.deps, "propose_bulk_change", { title: "x", changes: [row("jc-1"), row("jc-1")] })).text, /already in this bulk change/);
  assert.equal(bulk.bulkDocKeys({ resource: "production-orders", id: "pr-1", part: "jc-1" }, "/x")[0], "part:production-orders|pr-1|jc-1");
});

test("delivery order: other fields without the lines pass; a list that leaves a line out is still refused", async () => {
  const w = await world();
  assert.equal((await w.propose("PUT", "/api/delivery-orders/do-1", { remarks: "gate B" })).ok, true);
  assert.match((await w.propose("PUT", "/api/delivery-orders/do-1", { items: [] })).text, /would drop ID ending pr1/);
  // the handler replaces the lines only when the body carries the list
  assert.match(readFileSync("src/api/routes/delivery-orders/_helpers.ts", "utf8"), /if \(Array\.isArray\(body\.items\)\) \{/);
});

test("raw material: details can be changed; code, group, unit and balance cannot", async () => {
  const w = await world();
  assert.equal((await w.propose("PUT", "/api/raw-materials/rm-1", { minStock: 5 })).ok, true);
  assert.equal((await w.propose("PUT", "/api/raw-materials/rm-1", { status: "INACTIVE" })).ok, false, "hiding a material stays in the ERP");
  for (const k of ["itemCode", "itemGroup", "baseUOM", "balanceQty", "uomRelabel"]) assert.match((await w.propose("PUT", "/api/raw-materials/rm-1", { [k]: "x" })).text, /does not take/, k);
});

test("cash board and bank month: tick and close only, never untick or re-open (they delete a row)", async () => {
  const w = await world();
  const tick = { legId: "l1", accountCode: "310-0010", date: "2026-12-22" };
  assert.equal((await w.propose("POST", "/api/accounting/cash-position/tick", { ...tick, cleared: true })).ok, true);
  for (const v of [false, null, 0, "false"]) assert.equal((await w.propose("POST", "/api/accounting/cash-position/tick", { ...tick, cleared: v })).ok, false, String(v));
  assert.equal((await w.propose("POST", "/api/accounting/bank-reco/finalize", { accountCode: "310-0010", month: "2026-11" })).ok, true);
  for (const v of [true, null, 1, "true"]) assert.equal((await w.propose("POST", "/api/accounting/bank-reco/finalize", { accountCode: "310-0010", month: "2026-11", reopen: v })).ok, false, String(v));
});

test("supplier payment edit: every invoice line there now must be sent, with an amount", async () => {
  const w = await world();
  const go = (allocations, extra = {}) => w.propose("POST", "/api/supplier-payments/HPV-1/restate", { payFrom: "310-0010", date: "2026-12-22", allocations, ...extra });
  assert.equal((await go([{ piId: "pi-1", payMyrSen: 90 }, { piId: "pi-2", full: true }])).ok, true);
  assert.match((await go([{ piId: "pi-1", payMyrSen: 90 }])).text, /would drop ID ending pi2/);
  assert.match((await go([{ piId: "pi-1", payMyrSen: 90 }, { piId: "pi-2", payMyrSen: 0 }])).text, /would drop ID ending pi2/);
  assert.match((await go([{ piId: "pi-1", payMyrSen: 90 }, { piId: "pi-2", full: true }], { advanceSen: 0 })).text, /does not take "Advance"/);
});

test("no open route is left that takes a body but refuses every field", () => {
  const take = (m, p, body) => ch.changeRequestAllowed({ method: m, path: p, body }).ok;
  for (const p of ["/api/planning/proposals/approve", "/api/planning/proposals/reject", "/api/delivery-agent/proposals/approve", "/api/delivery-agent/proposals/reject"]) assert.equal(take("POST", p, { ids: ["a"] }), true, p);
  for (const a of ["cancel", "hold", "resume", "uncancel"]) assert.equal(take("POST", `/api/production-orders/pr-1/${a}`, { reason: "x" }), true, a);
});

const keep = await import("../src/api/lib/keep-lines.ts");
const WIP = () => [{ id: "w1", codeSegments: [{ type: "variant", value: "", variantCategory: "SIZE" }, { type: "word", value: "Divan-" }], processes: [{ dept: "Packing", deptCode: "PACKING", minutes: 18 }, { dept: "Upholstery", deptCode: "UPHOLSTERY", minutes: 15 }], materials: [{ code: "", name: "Fabric", qty: 4, scaling: [{ dimension: "divan", baseValue: 8 }] }], children: [{ id: "w2", codeSegments: [], processes: [{ deptCode: "FOAM", minutes: 4 }], materials: [], children: [] }] }];

test("BOM template: minutes and material quantity can be changed; a dropped process, material, WIP or segment is refused", () => {
  const edit = (f) => { const n = WIP(); f(n[0]); return keep.linesDropError(WIP(), n, "wipComponents"); };
  assert.equal(edit((w) => { w.processes[0].minutes = 20; }), null);
  assert.equal(edit((w) => { w.materials[0].qty = 5; }), null);
  assert.equal(edit((w) => { w.children[0].processes.push({ deptCode: "FIBRE", minutes: 3 }); }), null);
  assert.match(edit((w) => { w.processes.pop(); }), /UPHOLSTERY/);
  assert.match(edit((w) => { w.children = []; }), /w2/);
  assert.match(edit((w) => { w.materials = []; }), /Fabric/);
  assert.match(edit((w) => { w.codeSegments.pop(); }), /nothing to tell them apart/);
  const r = ch.matchRoute("PUT", "/api/bom/templates/x").route;
  assert.equal(r.beforePath, "/api/bom/templates/:id", "read back one template");
});

test("lists the ERP only adds to or updates: an entry left out stays, 0 (a delete) is refused, wrong fields too", async () => {
  const w = await world();
  for (const h of [true, false]) w.db.kv.set(ch.moduleSwitchKey("outsource-piece", h), JSON.stringify({ enabled: true }));
  const st = (rows) => w.propose("PUT", "/api/accounting/stock-take", { ym: "2026-11", rows });
  assert.equal((await st([{ itemGroup: "FOAM", valueSen: 100 }])).ok, true);
  assert.match((await st([{ itemGroup: "FOAM", valueSen: 0 }])).text, /more than 0/);
  // the whole priced count (lines) is never sent without a read that shows it: refused
  assert.equal((await w.propose("PUT", "/api/accounting/stock-take", { ym: "2026-11", rows: [], lines: [{ code: "a" }] })).ok, false);
  const rate = (rates) => w.propose("PUT", "/api/outsource-piece/rates", { workerId: "w1", rates });
  const okRate = await rate([{ itemCode: "A", rateSen: 100 }]);
  assert.equal(okRate.ok, true, okRate.text);
  assert.match((await rate([{ itemCode: "A", rateSen: 100, x: 1 }])).text, /entries take only/);
  // the handlers really are upserts
  assert.match(readFileSync("src/api/routes/outsource-piece.ts", "utf8"), /ON CONFLICT \(worker_id, item_code\)\s+DO UPDATE/);
  assert.match(readFileSync("src/api/routes/accounting.ts", "utf8"), /ON CONFLICT \(org_id, item_group, ym\)\s+DO UPDATE/);
});

test("stock count: the first count of a month needs nothing there; later every counted code must be sent", async () => {
  const route = ch.matchRoute("PUT", "/api/stock-count/count").route;
  const go = (count, lines) => ch.ownLinesError({ read: async () => ({ status: 200, body: { success: true, data: { count, finance: null } } }) }, route, {}, { ym: "2026-12", lines });
  assert.equal(await go(null, [{ code: "A", qty: 1 }]), null);
  assert.equal(await go({ lines: [{ code: "A", qty: 1 }] }, [{ code: "A", qty: 0 }, { code: "B", qty: 2 }]), null);
  assert.match(await go({ lines: [{ code: "A", qty: 1 }, { code: "B", qty: 1 }] }, [{ code: "A", qty: 1 }]), /would drop B/);
});

test("a BOM template whose id has brackets (every bedframe size, every sofa side) is matched and read back", () => {
  const hit = ch.matchRoute("PUT", "/api/bom/templates/bom-tpl-1003-(K)");
  assert.equal(hit?.route.path, "/api/bom/templates/:id");
  assert.equal(ch.fillPath(hit.route.beforePath, hit.params), "/api/bom/templates/bom-tpl-1003-(K)");
  assert.equal(ch.matchRoute("PUT", "/api/bom/templates/a%28K%29"), null, "one spelling only");
});

test("an empty list never clears stored lines, whether or not they can be read back; an access list still may", async () => {
  const w = await world();
  const read = w.deps.read;
  w.deps.read = async (p) => (p === "/api/bom/templates/t1" ? { status: 200, body: { success: true, data: { id: "t1", wipComponents: WIP(), l1Materials: [] } } } : read(p));
  for (const h of [true, false]) w.db.kv.set(ch.moduleSwitchKey("bom", h), JSON.stringify({ enabled: true }));
  assert.match((await w.propose("PUT", "/api/bom/templates/t1", { wipComponents: [] })).text, /would drop w1/);
  assert.match((await w.propose("PUT", "/api/bom/templates/t1", { l1Processes: [] })).text, /sent empty/);
  assert.equal((await w.propose("PUT", "/api/bom/templates/t1", { l1Materials: [] })).ok, true, "empty already: nothing to lose");
  // a bill now has a read-back: one that cannot be read is refused before any line check
  assert.equal((await w.propose("PUT", "/api/accounting/other-party-bills/B1", { billDate: "2026-12-22", items: [] })).ok, false);
  assert.match(ch.childDropError(null, { items: [] }) ?? "", /sent empty/, "no read at all: an empty list is refused");
});

test("a list edit shows what changed inside it, one line per value, and never hides a difference", async () => {
  const { listChanges } = await import("../src/api/lib/mcp-list-diff.ts");
  const edit = (f) => { const n = WIP(); f(n[0]); return listChanges("wipComponents", WIP(), n).map((c) => [c.field, c.before, c.after]); };
  assert.deepEqual(edit((w) => { w.processes[0].minutes = 20; }), [["wipComponents › w1 › processes › PACKING › minutes", 18, 20]]);
  assert.deepEqual(edit((w) => { w.materials[0].scaling[0].baseValue = 9; }), [["wipComponents › w1 › materials › Fabric › scaling › line 1 › baseValue", 8, 9]]);
  assert.deepEqual(edit((w) => { w.children[0].processes.push({ deptCode: "FIBRE", minutes: 3 }); })[0].slice(0, 2), ["wipComponents › w1 › children › w2 › processes › FIBRE", "(none)"]);
  assert.equal(edit((w) => { w.processes.pop(); })[0][2], "(removed)");
  assert.deepEqual(edit((w) => { w.processes.reverse(); }), [["wipComponents › w1 › processes › order of the lines", "as now", "changed"]]);
  assert.deepEqual(edit((w) => { delete w.processes[0].dept; }), [["wipComponents › fields not sent", "dept", "(left to the ERP)"]]);
  assert.equal(listChanges("items", undefined, [{ a: 1 }]), null, "never read: the value itself is shown");
  const p = { docs: [{ resource: "bom", id: "t1", number: "t1", readPath: "/x", fields: [{ label: "wipComponents", get: "wipComponents", before: WIP(), intended: WIP().map((x) => ({ ...x, quantity: 2 })) }] }], requests: [] };
  assert.deepEqual(ch.changePairs(p).map((x) => [x.field, x.after]), [["WIP parts › W1 › Quantity", "2"]]);
});

test("job card completion: set with a date and PIC, or take it off — high, as the production page sends it, many at once", async () => {
  const w = await world();
  const set = await w.propose("PATCH", "/api/production-orders/pr-1", { jobCardId: "jc-1", completedDate: "2026-12-21", pic1Id: "worker-1" });
  assert.equal(set.ok, true, set.text);
  assert.equal(set.tier, "high");
  assert.match(set.summary, /completion date: \(empty\) -> 21\/12\/2026/);
  assert.match(set.summary, /moves WIP stock/);
  w.po.jobCards[0] = { ...w.po.jobCards[0], status: "COMPLETED", completedDate: "2026-12-20", pic1Id: "worker-1" };
  const off = await w.propose("PATCH", "/api/production-orders/pr-1", { jobCardId: "jc-1", completedDate: null, pic1Id: null });
  assert.equal(off.ok, true, off.text);
  assert.match(off.summary, /completion date: 20\/12\/2026 -> \(empty\)/);
  assert.match(off.summary, /status: Completed -> Waiting/);
  assert.match(off.summary, /gives the WIP stock back/);
  const row = (id) => ({ method: "PATCH", path: "/api/production-orders/pr-1", body: { jobCardId: id, completedDate: "2026-12-21" } });
  const many = await wa.proposeChange(w.deps, "propose_bulk_change", { title: "complete", changes: [row("jc-1"), row("jc-2")] });
  assert.equal(many.ok, true, many.text);
});
