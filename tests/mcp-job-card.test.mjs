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
const plainLib = await import("../src/api/lib/mcp-job-card-plain.ts");

const STAGES = ["FAB_CUT", "FAB_SEW", "WOOD_CUT", "FRAMING", "WEBBING", "FOAM", "FIBRE", "UPHOLSTERY", "PACKING", "QC", "DRILLING", "SPRAY", "ASSEMBLY", "FINISHING"];
function seedOrder() {
  return {
    id: "zz-po-1",
    poNo: "ZZTEST-PO-2612-001",
    status: "IN_PROGRESS",
    salesOrderId: "zz-so-1",
    companySOId: "ZZTEST-SO-1",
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
  // The sales order's other production order (cascadePoCompletionToSO: READY_TO_SHIP only when all are COMPLETED).
  const soPOs = [{ id: "zz-po-1", status: "IN_PROGRESS" }, { id: "zz-po-9", status: "IN_PROGRESS" }];
  const read = async (path, q) => {
    if (path === "/api/sales-orders/zz-so-1") return { status: 200, body: { success: true, data: { id: "zz-so-1", companySOId: "ZZTEST-SO-1" }, linkedPOs: soPOs } };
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
  return { orders, read, soPOs };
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
  assert.match(p.summary, /work-in-progress stock/);
  assert.match(p.summary, /Status: Waiting -> Completed/);
  assert.match(p.summary, /Person in charge: none -> ZZTEST Aung Min/);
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
  assert.match(src, /UPDATE job_cards SET\s+status = v\.column2, completedDate = v\.column3[\s\S]{0,600}WHERE job_cards\.id = v\.column1\$\{sequenceGuardPairsSql/);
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
  assert.match((await go({ production_order: "ZZTEST-PO-2612-002" })).text, /is Cancelled/);
  assert.match((await go({ completed_date: "2099-12-31" })).text, /future/);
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

// ── plain language for office staff (owner 2026-12-17) ──
const LEAKS = /zz-po-|zz-jc-|zz-w-|pic1Id|pic1Name|jobCardId|completedDate|WAITING|COMPLETED|\/api\/|PATCH|PIC id|2026-12-17/;

test("plain summary: one sentence, Order / Stage / Status / Completion date / Person in charge, no ids, field names or codes", async () => {
  const h = await harness();
  const p = await wa.proposeChange(h.deps, "propose_job_card_complete", ARGS);
  const pl = stored(h.deps);
  assert.equal(pl.title, "Mark the Webbing job card of ZZTEST-PO-2612-001 as completed on 17 Dec 2026, done by ZZTEST Aung Min.");
  assert.doesNotMatch(p.summary, LEAKS);
  for (const l of ["Order: ZZTEST-PO-2612-001", "Stage: Webbing", "Status: Waiting -> Completed", "Completion date: not set -> 17 Dec 2026", "Person in charge: none -> ZZTEST Aung Min"]) assert.ok(p.summary.includes(`- ${l}`), l);
  for (const x of plainLib.PLAIN_EFFECTS) assert.ok(p.summary.includes(x), x);
  assert.ok(p.summary.includes("Pieces not yet scanned are recorded as done by ZZTEST Aung Min"));
  assert.doesNotMatch(p.summary, /will be marked complete|ready to ship/, "not the last stage: no order / SO line");
  // The Approvals page and the Super Admin view: the same plain pairs, no ids.
  const pairs = ch.changePairs(pl);
  assert.deepEqual(pairs.map((x) => `${x.field}: ${x.before} -> ${x.after}`), ["Status: Waiting -> Completed", "Completion date: not set -> 17 Dec 2026", "Person in charge: none -> ZZTEST Aung Min"]);
  assert.doesNotMatch(JSON.stringify([pairs, ch.changeLines(pl, true), plainLib.plainJobCard(pl)]), LEAKS);
  // The stored payload keeps its own labels, ids and values (stale check, audit).
  assert.deepEqual(pl.docs[0].fields.map((f) => f.label), ["Webbing status", "Webbing completion date", "Webbing PIC", "Webbing PIC id"]);
  assert.equal(pl.requests[0].body.pic1Id, "zz-w-1");
});

test("plain summary: the last stage completes the production order; the SO line only when its other POs are completed; already-completed card has no effects", async () => {
  const h = await harness();
  for (const j of h.w.orders["zz-po-1"].jobCards) if (j.id !== "zz-jc-5") j.status = "COMPLETED";
  await wa.proposeChange(h.deps, "propose_job_card_complete", ARGS);
  let v = plainLib.plainJobCard(stored(h.deps));
  assert.ok(v.effects.includes("This is the last stage, so production order ZZTEST-PO-2612-001 will be marked complete"));
  assert.ok(!v.effects.some((x) => /ready to ship/.test(x)), "another PO of the SO is still open: no SO line");
  h.w.soPOs[1].status = "COMPLETED";
  await wa.proposeChange(h.deps, "propose_job_card_complete", ARGS);
  v = plainLib.plainJobCard(stored(h.deps));
  assert.ok(v.effects.includes("Sales order ZZTEST-SO-1 will then be ready to ship"));
  assert.doesNotMatch(JSON.stringify(v), LEAKS);

  // HB-only bedframe: the DIVAN cards do not hold the order open (filterJcsForCompletionGate).
  const hb = await harness();
  const po = hb.w.orders["zz-po-1"];
  Object.assign(po, { itemCategory: "BEDFRAME", specialOrder: "Headboard Only" });
  for (const j of po.jobCards) j.status = j.id === "zz-jc-5" ? "WAITING" : "COMPLETED";
  po.jobCards[0].status = "WAITING";
  po.jobCards[0].wipType = "DIVAN";
  await wa.proposeChange(hb.deps, "propose_job_card_complete", ARGS);
  assert.ok(plainLib.plainJobCard(stored(hb.deps)).effects.some((x) => /will be marked complete/.test(x)), "the DIVAN card is not counted");
  po.jobCards[0].wipType = "HB";
  await wa.proposeChange(hb.deps, "propose_job_card_complete", ARGS);
  assert.ok(!plainLib.plainJobCard(stored(hb.deps)).effects.some((x) => /will be marked complete/.test(x)), "a counted open card: not the last stage");

  const h2 = await harness();
  Object.assign(h2.w.orders["zz-po-1"].jobCards[4], { status: "COMPLETED", completedDate: "2026-12-16", pic1Id: "zz-w-3", pic1Name: "ZZTEST Mya" });
  const p = await wa.proposeChange(h2.deps, "propose_job_card_complete", ARGS);
  v = plainLib.plainJobCard(stored(h2.deps));
  assert.deepEqual(v.effects, []);
  assert.deepEqual(v.changes.map((c) => `${c.label}: ${c.before} -> ${c.after}`), ["Completion date: 16 Dec 2026 -> 17 Dec 2026", "Person in charge: ZZTEST Mya -> ZZTEST Aung Min"]);
  assert.match(v.sentence, /^Change the Webbing job card of ZZTEST-PO-2612-001 \(already completed\) to completed on 17 Dec 2026, done by ZZTEST Aung Min\.$/);
  assert.doesNotMatch(p.summary, LEAKS);
  assert.equal(plainLib.plainDate("2026-02-05"), "5 Feb 2026");
  assert.equal(plainLib.plainStatus("IN_PROGRESS"), "In progress");
});

test("plain summary: a PIC with no name never renders 'done by .'", () => {
  const p = { name: "propose_job_card_complete", tier: "high", docs: [{ number: "ZZTEST-PO-1", fields: [{ label: "Webbing status", before: "WAITING", intended: "COMPLETED" }, { label: "Webbing completion date", before: null, intended: "2026-12-17" }, { label: "Webbing PIC", before: null, intended: "" }, { label: "Webbing PIC id", before: null, intended: "zz-w-9" }] }] };
  const v = plainLib.plainJobCard(p);
  assert.equal(v.sentence, "Mark the Webbing job card of ZZTEST-PO-1 as completed on 17 Dec 2026.");
  assert.ok(v.effects.includes("Pieces not yet scanned are recorded as done"));
  assert.doesNotMatch(JSON.stringify(v), /done by \.|zz-w-9/);
});

test("Approvals page: the plain view, no 'Exactly what runs' for it; Approve for the requester's own row, only Stop on others' for Super Admin", () => {
  const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  const admin = src("src/api/routes/mcp-admin.ts");
  assert.match(admin, /title: plain \? plain\.sentence/);
  assert.match(admin, /requests: state === "waiting" && technical &&/);
  // Technical details: only a Super Admin, only on their own rows (never a delegate's view), collapsed.
  assert.match(admin, /rows\.map\(\(r\) => \(\{ \.\.\.approvalView\(r, now, role\(c\) === "SUPER_ADMIN"\)/);
  assert.match(admin, /viewForDelegate\(approvalView\(d\.row, now\)/);
  assert.match(admin, /summary: plain \? "" : r\.summary/);
  // Only the requester's own row can be claimed for Approve; a Super Admin's Stop never touches their own and never approves.
  assert.match(src("src/api/lib/mcp-actions.ts"), /SET used_at = \?\s+WHERE id = \? AND user_id = \? AND awaiting_since IS NOT NULL/);
  assert.match(src("src/api/lib/mcp-approval-oversight.ts"), /WHERE id = \? AND user_id <> \? AND awaiting_since IS NOT NULL/);
  const ui = src("src/pages/settings/AiConnectorApprovals.tsx");
  const own = ui.slice(ui.indexOf("export function ApprovalRow("), ui.indexOf("function EveryoneRowView("));
  const everyone = ui.slice(ui.indexOf("function EveryoneRowView("), ui.indexOf("export function AiConnectorApprovals("));
  assert.match(own, /\{r\.plain && <PlainChange plain=\{r\.plain\} \/>\}/);
  assert.match(own, /waitingRow \? \([\s\S]*onDecide\(r\.id, "approve"\)[\s\S]*Approve/);
  // The header already says "waiting for your approval"; each line shows the time left instead.
  assert.match(own, /\{timeLeft\(r\.expiresAt\)\}/);
  assert.match(own, /<details[\s\S]{0,200}Technical details/);
  // Others' rows: Stop only; the Super Admin's own row only links to Mine (tests/mcp-approval-requester.test.mjs).
  assert.doesNotMatch(everyone, /onDecide|"approve"/, "the Everyone view never approves");
  // Mine is the default and carries a count badge; non-admins see only their own list (no toggle needed).
  assert.match(ui, /useState<"mine" \| "all">\("mine"\)/);
  assert.match(ui, /\["mine", "Mine", waitingCount\]/);
});

// 26 Dec 2026: seven completions were approved in one go, newest first. Upholstery was tried before the Foam Bonding
// it waits for, was refused, and the approval was used up: "Approved, but not saved", nine times.
test("approved before its earlier step: nothing is saved, it still waits, and the same Approve goes through later", async () => {
  const h = await harness();
  const p = await wa.proposeChange(h.deps, "propose_job_card_complete", ARGS);
  assert.equal(await actions.markAwaitingApproval(h.deps.db, p.confirmationId, "t1", "zztest-office", h.deps.now()), true);
  const row = () => h.deps.db.rows.get(p.confirmationId);
  const save = h.deps.write;
  h.deps.write = async () => ({ status: 409, body: { success: false, code: "UPSTREAM_INCOMPLETE", error: "ZZTEST Arm (Framing) must be completed first." } });
  const early = await wa.approveInApp(h.deps, p.confirmationId);
  assert.equal(early.ok, false);
  assert.equal(early.waits, true);
  assert.equal(early.text, "Not saved yet — ZZTEST Arm (Framing) must be completed first. Approve that step first. This one still waits here.");
  assert.equal(row().used_at, null, "not used up");
  assert.equal(row().result_status ?? null, null);
  assert.equal(h.audits.length, 0);
  h.deps.write = save;
  const later = await wa.approveInApp(h.deps, p.confirmationId);
  assert.equal(later.ok, true, later.text);
  assert.equal(h.w.orders["zz-po-1"].jobCards[4].status, "COMPLETED");
  assert.equal((await wa.approveInApp(h.deps, p.confirmationId)).status, 404, "still single use");
});

test("any other refusal ends the approval as before", async () => {
  const h = await harness();
  const p = await wa.proposeChange(h.deps, "propose_job_card_complete", ARGS);
  await actions.markAwaitingApproval(h.deps.db, p.confirmationId, "t1", "zztest-office", h.deps.now());
  h.deps.write = async () => ({ status: 409, body: { success: false, error: "ZZTEST somebody saved it first" } });
  const o = await wa.approveInApp(h.deps, p.confirmationId);
  assert.equal(o.waits, undefined);
  assert.equal(h.deps.db.rows.get(p.confirmationId).result_status, 409);
});
