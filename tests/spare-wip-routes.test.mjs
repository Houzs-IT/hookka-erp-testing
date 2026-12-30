// Spare WIP through the real endpoints.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { hasSqlite, openDb, seed, confirmOrder } from "./_spare-wip-db.mjs";
import adjustments from "../src/api/routes/stock-adjustments.ts";
import inventoryWip from "../src/api/routes/inventory-wip.ts";
import { applyPoStatusChange, applyPoUpdate, fetchPO, attachCustomerSO } from "../src/api/routes/production-orders/_helpers.ts";
import { giveSpareToOrder } from "../src/api/lib/spare-wip-hooks.ts";

function appFor(db, role = "SUPER_ADMIN") {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db); c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", role);
    await next();
  });
  app.route("/adj", adjustments);
  app.route("/wip", inventoryWip);
  app.post("/give/:id", async (c) => c.json(await giveSpareToOrder(c, c.req.param("id"), "h1")));
  app.patch("/po/:id", (c) => applyPoUpdate(c, c.req.param("id")));
  app.post("/po/:id/:next", (c) => applyPoStatusChange(c, c.req.param("id"), c.req.param("next")));
  return async (method, path, body) => {
    const res = await app.request(path, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) }, {}, { waitUntil() {}, passThroughOnException() {} });
    return { status: res.status, body: await res.json() };
  };
}
const t = (name, fn) =>
  test(name, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
    const db = openDb();
    seed(db);
    db.raw.exec(`CREATE TABLE users (id TEXT, display_name TEXT, email TEXT);
      INSERT INTO users VALUES ('u1', 'Office', NULL);
      CREATE TABLE so_status_changes (id TEXT, auto_actions TEXT);
      INSERT INTO so_status_changes VALUES ('h1', '["Created PO"]');
      CREATE TABLE piece_pics (id TEXT, job_card_id TEXT, piece_no INTEGER, pic1_id TEXT, pic2_id TEXT);
      ALTER TABLE production_orders ADD COLUMN pre_cancel_status TEXT;`);
    await fn(db, appFor(db));
  });

async function armLine(call, qty = 1) {
  const o = await call("GET", "/adj/spare-options?category=SOFA&model=5531");
  const part = o.body.data.parts.find((p) => p.partName === "Left Arm");
  return { category: "SOFA", model: "5531", partId: part.id, deptCode: "FOAM", direction: "IN", qty, reason: "FOUND" };
}
const CODE = "5531 -Left Arm (Foam)";

t("options, save, list, history and reconcile agree", async (db, call) => {
  const top = await call("GET", "/adj/spare-options");
  assert.ok(top.body.data.models.some((m) => m.model === "1003"));
  assert.ok(top.body.data.config.specials.includes("Front Drawer"));
  const saved = await call("POST", "/adj/wip-bulk", { requestId: "r1", lines: [await armLine(call, 3)] });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.equal((await call("POST", "/adj/wip-bulk", { requestId: "r1", lines: [await armLine(call, 3)] })).body.replayed, true);
  const list = await call("GET", "/wip");
  const row = list.body.data.find((r) => r.wipCode === CODE);
  assert.deepEqual([row.totalQty, row.spareQty, row.ordersQty, row.category], [3, 3, 0, "SOFA"]);
  const h = await call("GET", `/wip/spare-history?code=${encodeURIComponent(CODE)}`);
  assert.deepEqual(h.body.data.map((m) => [m.kind, m.qty, m.by]), [["IN", 3, "Office"]]);
  assert.equal((await call("GET", "/wip/reconcile")).body.summary.disagreeing, 0);
  const reset = await call("POST", "/wip/reset", {});
  assert.equal(reset.body.summary.toChange, 0, "reset leaves spare alone");
});

t("bad lines come back with their line; the old single form follows the same rule", async (db, call) => {
  const bad = await call("POST", "/adj/wip-bulk", { requestId: "r1", lines: [{ ...(await armLine(call)), qty: 0 }] });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.errors[0].line, 1);
  await call("POST", "/adj/wip-bulk", { requestId: "r2", lines: [await armLine(call, 2)] });
  const id = db.raw.prepare("SELECT id FROM wip_items").get().id;
  const over = await call("POST", "/adj", { type: "WIP", itemId: id, qtyDelta: -5, reason: "DAMAGED" });
  assert.equal(over.status, 400);
  assert.match(over.body.error, /Only 2 spare/);
  const ok = await call("POST", "/adj", { type: "WIP", itemId: id, qtyDelta: -1, reason: "DAMAGED" });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.data.itemCode, CODE);
});

async function used(db, call) {
  await call("POST", "/adj/wip-bulk", { requestId: "r1", lines: [await armLine(call)] });
  const [po] = await confirmOrder(db, "a", [{ code: "5531-1A(LHF)", size: "28" }]);
  const given = await call("POST", "/give/a");
  assert.equal(given.body.used.length, 1, JSON.stringify(given.body));
  return { po, given };
}
const spareLeft = (db) => db.raw.prepare("SELECT qty FROM spare_wip").get().qty;
const done = (db, po) => db.raw.prepare("SELECT COUNT(*) AS n FROM job_cards WHERE production_order_id = ? AND status = 'COMPLETED'").get(po).n;

t("use: order history, order progress and the mark on the cards", async (db, call) => {
  const { po } = await used(db, call);
  assert.match(db.raw.prepare("SELECT auto_actions AS a FROM so_status_changes").get().a, /Created PO.*Used spare 5531 -Left Arm \(Foam\) x1/);
  const row = db.raw.prepare("SELECT status, progress FROM production_orders WHERE id = ?").get(po);
  assert.equal(row.status, "PENDING", "nobody has started: the shared rule waits for a step in progress");
  assert.ok(row.progress > 0);
  const out = await fetchPO(db, po);
  await attachCustomerSO(db, [out]).catch(() => {});
  const marked = out.jobCards.filter((j) => j.fromSpare === CODE);
  assert.equal(marked.length, 5);
  assert.ok(marked.every((j) => j.status === "COMPLETED"));
});

t("undoing one step on the production screen returns the piece once", async (db, call) => {
  const { po } = await used(db, call);
  const card = db.raw.prepare("SELECT id FROM job_cards WHERE status = 'COMPLETED' AND department_code = 'WEBBING'").get().id;
  const r1 = await call("PATCH", `/po/${po}`, { jobCardId: card, status: "WAITING", completedDate: "" });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(done(db, po), 0);
  assert.equal(spareLeft(db), 1);
  const r2 = await call("PATCH", `/po/${po}`, { jobCardId: card, status: "WAITING", completedDate: "" });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(spareLeft(db), 1);
  assert.equal((await call("GET", "/wip/reconcile")).body.summary.disagreeing, 0);
});

t("cancelling one production order returns it, un-cancel takes it again", async (db, call) => {
  const { po } = await used(db, call);
  const c = await call("POST", `/po/${po}/CANCELLED`, {});
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.match(c.body.spareNotes[0], /Returned to spare/);
  assert.equal(spareLeft(db), 1);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM job_cards WHERE status <> 'CANCELLED'").get().n, 0);
  await call("POST", `/po/${po}/UNCANCEL`, {});
  assert.equal(spareLeft(db), 0);
  assert.equal(done(db, po), 5);
});

test("order routes: allocation runs after the confirm is saved; the rebuild returns first", () => {
  const src = readFileSync(new URL("../src/api/routes/sales-orders.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const confirm = src.indexOf("await joinedBatch(few, confirmWrites);");
  const give = src.indexOf("giveSpareToOrder(c, id, statusChangeId, saved, actor)");
  assert.ok(confirm > 0 && give > confirm, "a spare failure can never undo a confirm");
  assert.match(src, /const saved = joinedReads\(c\.var\.DB\);/, "a handle that remembers answers would miss who won a race for a piece");
  assert.match(src, /\.\.\.heldBack\.statements, \.\.\.back\.statements, \.\.\.built\.statements, \.\.\.plan\.statements,/);
  assert.equal((src.match(/AND \$\{NOT_FROM_SPARE_SQL\}/g) ?? []).length, 4, "both edit gates, the override and the cancel check");
});
