// propose_job_card_complete (owner 2026-12-17): office staff backfill ONE job
// card's completion date and PIC through the production page's own route
// (PATCH /api/production-orders/:id {jobCardId, ...}), as themselves. Only that
// card is sent; a stale card at confirm is refused; the audit row is written.
// ZZTEST fixtures only.
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { fakeDb } from "./_mcp-fake-db.mjs";

const ch = await import("../src/api/lib/mcp-change.ts");
const wa = await import("../src/api/lib/mcp-write-actions.ts");
const actions = await import("../src/api/lib/mcp-actions.ts");
const jcLib = await import("../src/api/lib/mcp-job-card.ts");

const STAGES = ["FAB_CUT", "FAB_SEW", "WOOD_CUT", "FRAMING", "WEBBING", "FOAM", "FIBRE", "UPHOLSTERY", "PACKING", "QC", "DRILLING", "SPRAY", "ASSEMBLY", "FINISHING"];
function seedOrder() {
  return {
    id: "zz-po-1",
    poNo: "ZZTEST-PO-2612-001",
    status: "IN_PROGRESS",
    jobCards: STAGES.map((d, i) => ({ id: `zz-jc-${i + 1}`, departmentCode: d, departmentName: d === "WEBBING" ? "Webbing" : d, status: "WAITING", completedDate: null, pic1Id: null, pic1Name: null, wipLabel: `ZZTEST WIP ${i + 1}` })),
  };
}

function world() {
  const orders = { "zz-po-1": seedOrder(), "zz-po-2": { ...seedOrder(), id: "zz-po-2", poNo: "ZZTEST-PO-2612-002", status: "CANCELLED" }, "zz-po-3": { ...seedOrder(), id: "zz-po-3", poNo: "ZZTEST-PO-DUP" }, "zz-po-4": { ...seedOrder(), id: "zz-po-4", poNo: "ZZTEST-PO-DUP" } };
  const workers = [
    { id: "zz-w-1", empNo: "ZZ001", name: "ZZTEST Aung Min" },
    { id: "zz-w-2", empNo: "ZZ002", name: "ZZTEST Aung Ko" },
    { id: "zz-w-3", empNo: "ZZ003", name: "ZZTEST Mya" },
  ];
  const read = async (path, q) => {
    const m = /^\/api\/production-orders\/([^/]+)$/.exec(path);
    if (m) return orders[m[1]] ? { status: 200, body: { success: true, data: structuredClone(orders[m[1]]) } } : { status: 404, body: { success: false } };
    if (path === "/api/workers") return { status: 200, body: { success: true, data: workers } };
    if (path === "/api/search") {
      const want = String(q?.q ?? "").toLowerCase();
      const items = Object.values(orders).filter((o) => o.poNo.toLowerCase().includes(want)).map((o) => ({ id: o.id, label: o.poNo }));
      return { status: 200, body: { success: true, data: { groups: [{ kind: "production_order", items }] } } };
    }
    return { status: 404, body: {} };
  };
  return { orders, read };
}

async function harness() {
  const db = fakeDb();
  await actions.setActionsEnabled(db, true, "admin");
  for (const high of [false, true]) db.kv.set(ch.moduleSwitchKey("production-orders", high), JSON.stringify({ enabled: true }));
  const w = world();
  const writes = [];
  const audits = [];
  const deps = {
    db,
    tokenId: "t1",
    userId: "zztest-office",
    userName: "ZZTEST Office",
    role: "SUPER_ADMIN",
    now: () => Date.parse("2026-12-17T04:00:00Z"),
    can: async () => true,
    read: w.read,
    // The route as the production page's PATCH: only the card named by jobCardId changes.
    write: async (_id, req) => {
      writes.push(req);
      const po = w.orders[req.path.split("/").pop()];
      const jc = po.jobCards.find((j) => j.id === req.body.jobCardId);
      if (req.body.status) jc.status = req.body.status;
      jc.completedDate = req.body.completedDate;
      jc.pic1Id = req.body.pic1Id;
      jc.pic1Name = "ZZTEST Aung Min";
      return { status: 200, body: { success: true } };
    },
    auditEntry: async (e) => audits.push(e),
  };
  return { deps, writes, audits, w };
}
const ARGS = { production_order: "ZZTEST-PO-2612-001", stage: "Webbing", completed_date: "2026-12-17", pic: "ZZTEST Aung Min" };
const stored = (deps) => [...deps.db.rows.values()].map((r) => JSON.parse(r.payload_json ?? "{}")).filter((x) => x.name === "propose_job_card_complete").pop();
const changeDeps = (h) => ({ db: h.deps.db, read: h.deps.read, write: h.deps.write, can: h.deps.can, role: "SUPER_ADMIN", audit: h.deps.auditEntry });

test("propose: one PATCH for the Webbing card only, through the production page's route; high, with the completion effects listed", async () => {
  const h = await harness();
  const p = await wa.proposeChange(h.deps, "propose_job_card_complete", ARGS);
  assert.equal(p.ok, true, p.text);
  assert.equal(p.tier, "high");
  assert.match(p.summary, /WIP stock/);
  assert.match(p.summary, /Webbing status: "?WAITING"? -> "?COMPLETED"?/);
  assert.match(p.summary, /Webbing PIC: .*ZZTEST Aung Min/);
  assert.equal(h.writes.length, 0, "nothing written at propose");
  const pl = stored(h.deps);
  assert.equal(pl.requests.length, 1);
  assert.equal(pl.requests[0].method, "PATCH");
  assert.equal(pl.requests[0].path, "/api/production-orders/zz-po-1");
  assert.deepEqual(pl.requests[0].body, { jobCardId: "zz-jc-5", completedDate: "2026-12-17", pic1Id: "zz-w-1", status: "COMPLETED" });
});

test("confirm: only that card changes, the other 13 are untouched; the audit row names the tool and the AI connector", async () => {
  const h = await harness();
  const before = structuredClone(h.w.orders["zz-po-1"].jobCards);
  await wa.proposeChange(h.deps, "propose_job_card_complete", ARGS);
  const o = await ch.runChange(changeDeps(h), "mcpa_jc", stored(h.deps));
  assert.equal(o.ok, true, o.text);
  assert.equal(h.writes.length, 1);
  const after = h.w.orders["zz-po-1"].jobCards;
  assert.equal(after.filter((j, i) => JSON.stringify(j) !== JSON.stringify(before[i])).map((j) => j.id).join(), "zz-jc-5");
  assert.equal(after[4].status, "COMPLETED");
  assert.equal(after[4].completedDate, "2026-12-17");
  assert.equal(h.audits.length, 1);
  assert.equal(h.audits[0].resource, "production-orders");
  assert.equal(h.audits[0].resourceId, "zz-po-1");
  assert.equal(h.audits[0].after.via, "ai-connector");
  assert.equal(h.audits[0].after.tool, "propose_job_card_complete");
  // The route itself keys its job_cards UPDATE on the one card id (applyPoUpdate).
  const src = readFileSync(new URL("../src/api/routes/production-orders/_helpers.ts", import.meta.url), "utf8");
  assert.match(src, /UPDATE job_cards SET\s+status = \?, completedDate = \?[\s\S]{0,400}WHERE id = \?\$\{sequenceGuardSql/);
});

test("stale confirm: the card changed since the proposal = refused, nothing written", async () => {
  const h = await harness();
  await wa.proposeChange(h.deps, "propose_job_card_complete", ARGS);
  Object.assign(h.w.orders["zz-po-1"].jobCards[4], { status: "COMPLETED", completedDate: "2026-12-16", pic1Id: "zz-w-3", pic1Name: "ZZTEST Mya" });
  const o = await ch.runChange(changeDeps(h), "mcpa_jc", stored(h.deps));
  assert.equal(o.ok, false);
  assert.equal(o.status, 409);
  assert.match(o.text, /changed after you saw it/);
  assert.equal(h.writes.length, 0);
});

test("refused: wrong stage, ambiguous or unknown order, unknown or ambiguous PIC, cancelled order, a future date", async () => {
  const h = await harness();
  const go = (over) => wa.proposeChange(h.deps, "propose_job_card_complete", { ...ARGS, ...over });
  assert.match((await go({ stage: "Sewing room" })).text, /no "Sewing room" job card\. Its stages: .*Webbing/);
  assert.match((await go({ stage: "" })).text, /Give the stage/);
  assert.match((await go({ production_order: "ZZTEST-PO-DUP" })).text, /matches 2 production orders/);
  assert.match((await go({ production_order: "ZZTEST-PO-404" })).text, /No production order is numbered/);
  assert.match((await go({ pic: "ZZTEST Nobody" })).text, /No worker matches/);
  assert.match((await go({ pic: "ZZTEST Aung" })).text, /matches 2 workers/);
  assert.match((await go({ production_order: "ZZTEST-PO-2612-002" })).text, /CANCELLED/);
  assert.match((await go({ completed_date: "2026-12-31" })).text, /future/);
  assert.equal(h.writes.length, 0);
  // Several cards of the stage: job_card picks one.
  h.w.orders["zz-po-1"].jobCards.push({ ...h.w.orders["zz-po-1"].jobCards[4], id: "zz-jc-15", wipLabel: "ZZTEST WIP 15" });
  assert.match((await go({})).text, /2 "Webbing" job cards/);
  assert.equal((await go({ job_card: "ZZTEST WIP 15" })).ok, true);
});

test("the PIC: by id, employee number or full name; a card already completed only gets its date and PIC (normal)", async () => {
  assert.equal(jcLib.pickWorker([{ id: "zz-w-1", empNo: "ZZ001", name: "A" }], "ZZ001").ok, true);
  assert.equal(jcLib.pickWorker([{ id: "zz-w-1", empNo: "ZZ001", name: "ZZTEST  Aung Min" }], "zztest aung min").ok, true);
  const h = await harness();
  Object.assign(h.w.orders["zz-po-1"].jobCards[4], { status: "COMPLETED", completedDate: "2026-12-16", pic1Id: "zz-w-3", pic1Name: "ZZTEST Mya" });
  const p = await wa.proposeChange(h.deps, "propose_job_card_complete", ARGS);
  assert.equal(p.ok, true, p.text);
  assert.equal(p.tier, "normal");
  assert.equal(stored(h.deps).requests[0].body.status, undefined, "a TRANSFERRED / COMPLETED card keeps its status");
});
