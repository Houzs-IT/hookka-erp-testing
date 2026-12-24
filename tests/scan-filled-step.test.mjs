// What a worker's scan does to a step that was finished from WIP stock. Records
// today's behaviour of the three scan routes, not the wanted one; run it to print
// the table.
import assert from "node:assert/strict";
import { all, appFor, balance, count, one, openWorkOrderDb, order, punchIn, rid, T1, T2, t as base } from "./_work-order-db.mjs";
import { allocateSpareToOrder, cardsFilledFromSpare } from "../src/api/lib/spare-wip-store.ts";
import { recomputePoStatusAndProgress } from "../src/api/routes/production-orders/_helpers.ts";
import { computeMonthlyEfficiencyByWorker } from "../src/api/lib/efficiency-allowance.ts";
import { todayYmdMalaysia } from "../src/api/lib/worker-penalties.ts";

const SOFA = { code: "5531-1A(LHF)", size: "28", fabric: "BF-1" };
const PILLOW = { code: "5543-LONG PILLOW", fabric: "BF-1" };
const ARM = { category: "SOFA", model: "5531", part: "Left Arm" };
const COVER = { category: "BEDFRAME", model: "5543", part: "Main" };

/** An order with one part's steps, up to `dept`, finished from WIP stock. */
async function filled(db, call, item, part, dept) {
  db.raw.exec("ALTER TABLE workers ADD COLUMN department_codes TEXT; ALTER TABLE departments ADD COLUMN is_production INTEGER DEFAULT 1");
  db.raw.exec("CREATE TABLE working_hour_entries (worker_id TEXT, department_code TEXT, date TEXT, hours REAL, category TEXT)");
  const o = (await call("GET", `/adj/spare-options?category=${part.category}&model=${part.model}`)).body.data;
  const saved = await call("POST", "/adj/wip-bulk", { requestId: rid(), lines: [{
    category: part.category, model: part.model, partId: o.parts.find((p) => p.partName === part.part).id,
    direction: "IN", reason: "FOUND", qty: 1, deptCode: dept, fabricCode: "BF-1",
  }] });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const [po] = await order(db, "a", "2027-01-01", [item]);
  const r = await allocateSpareToOrder(db, {
    orgId: "hookka", salesOrderId: "a", actor: { id: "u1", name: "Office" }, afterPo: (id) => recomputePoStatusAndProgress(db, id),
  });
  assert.equal(r.used.length, 1, JSON.stringify(r));
  const ids = all(db, "SELECT id FROM job_cards WHERE production_order_id = ?", po).map((c) => c.id);
  const marked = await cardsFilledFromSpare(db, ids);
  const cards = all(db, "SELECT * FROM job_cards WHERE production_order_id = ?", po).filter((c) => marked.has(c.id));
  assert.ok(cards.every((c) => c.status === "COMPLETED" && !c.pic1_id), "filled steps start done with nobody on them");
  assert.ok(cards.every((c) => count(db, "piece_pics WHERE job_card_id = ?", c.id) === 0));
  return { po, card: (d) => cards.find((c) => c.department_code === d) };
}
const stock = (db) => JSON.stringify([all(db, "SELECT code, stock_qty FROM wip_items ORDER BY code"), all(db, "SELECT id, qty FROM spare_wip ORDER BY id"),
  all(db, "SELECT id, balance_qty FROM raw_materials ORDER BY id"), one(db, "SELECT COUNT(*) AS n, SUM(total_cost_sen) AS s FROM cost_ledger")]);
/** Minutes the payslip's efficiency gives each worker today. */
async function minutes(db) {
  const day = todayYmdMalaysia(new Date());
  const m = await computeMonthlyEfficiencyByWorker(db, day, day);
  return [m.get("w1")?.prodMinutes ?? 0, m.get("w2")?.prodMinutes ?? 0];
}
/** Scan, then read the filled card back. */
async function scan(db, call, name, card, path, body, want, headers = T1) {
  const before = { stock: stock(db), min: await minutes(db) };
  const res = await call("POST", `/api/production-orders/${card.production_order_id}/${path}`, { workerId: headers === T1 ? "w1" : "w2", ...body }, headers);
  const now = one(db, "SELECT * FROM job_cards WHERE id = ?", card.id);
  const min = await minutes(db);
  const out = {
    case: name, http: res.status, code: res.body.code ?? (res.body.error ? String(res.body.error).slice(0, 200) : ""),
    pic1: now.pic1_name ?? "", pic2: now.pic2_name ?? "", card: now.status,
    piecePics: all(db, "SELECT piece_no, pic1_name, pic2_name FROM piece_pics WHERE job_card_id = ?", card.id).map((p) => `${p.piece_no}:${p.pic1_name || "-"}/${p.pic2_name || "-"}`).join(" "),
    stockMoved: stock(db) !== before.stock, minutes: `${before.min.join("/")} -> ${min.join("/")}`,
    stillMarked: (await cardsFilledFromSpare(db, [card.id])).has(card.id), reply: JSON.stringify({ a: res.body.data?.alreadyComplete, n: res.body.data?.completedCount ?? res.body.data?.completedJcIds?.length }),
  };
  console.log(`MEASURED ${JSON.stringify(out)}`);
  assert.deepEqual([out.http, out.code, out.pic1, out.pic2, out.minutes], want, name);
  assert.deepEqual([out.card, out.stockMoved, out.stillMarked], ["COMPLETED", false, true], name);
  return out;
}

const t = (name, fn) => base(name, async (_db, _call) => {
  const db = openWorkOrderDb();
  await fn(db, appFor(db));
});

t("scan-complete, piece sticker", async (db, call) => {
  const o = await filled(db, call, SOFA, ARM, "WEBBING");
  punchIn(db, "w1", "WEBBING"); punchIn(db, "w2", "WEBBING");
  const c = o.card("WEBBING");
  await scan(db, call, "piece", c, "scan-complete", { jobCardId: c.id, pieceNo: 1 }, [200, "", "Ali", "", "0/0 -> 10/0"]);
  await scan(db, call, "piece, again", c, "scan-complete", { jobCardId: c.id, pieceNo: 1 }, [409, "ALREADY_PIC1", "Ali", "", "10/0 -> 10/0"]);
  db.raw.exec("UPDATE piece_pics SET last_scan_at = NULL");
  await scan(db, call, "piece, 2nd worker", c, "scan-complete", { jobCardId: c.id, pieceNo: 1 }, [200, "", "Ali", "Siti", "10/0 -> 5/5"], T2);
  assert.deepEqual(await balance(db), []);
});
t("scan-complete, whole card barcode", async (db, call) => {
  const o = await filled(db, call, SOFA, ARM, "WEBBING");
  punchIn(db, "w1", "WEBBING");
  const c = o.card("WEBBING");
  await scan(db, call, "barcode", c, "scan-complete", { jobCardId: c.id, completeWholeCard: true }, [200, "", "Ali", "", "0/0 -> 10/0"]);
  assert.deepEqual(await balance(db), []);
});
// A sewn piece fills Fab Cut and Fab Sew of its part.
t("scan-complete-dept, the only card of the department", async (db, call) => {
  const o = await filled(db, call, PILLOW, COVER, "FAB_SEW");
  punchIn(db, "w1", "FAB_CUT");
  await scan(db, call, "dept", o.card("FAB_CUT"), "scan-complete-dept", { deptCode: "FAB_CUT" }, [200, "", "Ali", "", "0/0 -> 10/0"]);
  await scan(db, call, "dept, again", o.card("FAB_CUT"), "scan-complete-dept", { deptCode: "FAB_CUT" }, [200, "", "Ali", "", "10/0 -> 10/0"]);
  punchIn(db, "w2", "FAB_CUT");
  await scan(db, call, "dept, 2nd worker", o.card("FAB_CUT"), "scan-complete-dept", { deptCode: "FAB_CUT" }, [200, "", "Ali", "Siti", "10/0 -> 5/5"], T2);
  assert.deepEqual(await balance(db), []);
});
t("scan-complete-shared, the only card of the department", async (db, call) => {
  const o = await filled(db, call, PILLOW, COVER, "FAB_SEW");
  db.raw.exec("UPDATE workers SET department_code = 'FAB_SEW'");
  punchIn(db, "w1", "FAB_SEW");
  await scan(db, call, "shared", o.card("FAB_SEW"), "scan-complete-shared", {}, [200, "", "", "", "0/0 -> 0/0"]);
  await scan(db, call, "shared, part sticker", o.card("FAB_SEW"), "scan-complete-shared", { wipKey: o.card("FAB_SEW").wip_key, pieceNo: 1 }, [200, "", "", "", "0/0 -> 0/0"]);
});
