// ---------------------------------------------------------------------------
// stock-adjustment-in-cost.test.mjs — a stock-IN adjustment must carry a cost.
//
// The page prefilled RM cost from a field GET /api/raw-materials never sends,
// and nothing required a cost, so an RM IN wrote an rm_batches layer at 0 sen
// that later FIFO consumption valued at zero. BUG-2026-12-01-681.
// Driven through the real Hono handler against a tiny recording mock D1.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on newer Node.
}

const adjApp = (await import(pathToFileURL(resolve(process.cwd(), "src/api/routes/stock-adjustments.ts")).href)).default;

function makeDb() {
  const writes = [];
  const rm = { id: "rm-1", itemCode: "RM-1", description: "Fabric", balanceQty: 10 };
  function prepare(raw) {
    const sql = raw.trim().replace(/\s+/g, " ");
    let b = [];
    const s = {
      sql,
      bind: (...a) => ((b = a), s),
      run: async () => (writes.push({ sql, b }), { success: true, meta: { changes: 1 } }),
      first: async () =>
        /FROM raw_materials WHERE id = \?/i.test(sql) ? { ...rm }
        : /FROM stock_adjustments WHERE id = \?/i.test(sql) ? { id: b[0], type: "RM" }
        : null,
      all: async () => ({ results: /FROM raw_materials WHERE id = \?/i.test(sql) ? [{ ...rm }]
        : /FROM wip_items WHERE org_id = \? AND id IN/i.test(sql) ? [{ id: "wip-1", code: "W", type: "BASE", deptStatus: "FRAMING", stockQty: 0 }]
        : [] }),
    };
    return s;
  }
  return { writes, prepare, batch: async (stmts) => { const out = []; for (const st of stmts) out.push(/^SELECT/i.test(st.sql) ? await st.all() : await st.run()); return out; } };
}

function post(db, body) {
  const root = new Hono();
  root.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u1");
    c.set("orgId", "org-test");
    await next();
  });
  root.route("/", adjApp);
  return root.request("/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

const layerInsert = (db) => db.writes.find((w) => /^INSERT INTO rm_batches/i.test(w.sql));

for (const unitCostSen of [0, undefined, -50]) {
  test(`an RM stock-in with unitCostSen=${unitCostSen} is refused, no cost layer written`, async () => {
    const db = makeDb();
    const res = await post(db, { type: "RM", itemId: "rm-1", qtyDelta: 5, unitCostSen, reason: "FOUND" });
    assert.equal(res.status, 400, await res.clone().text());
    assert.equal(layerInsert(db), undefined, "no 0-sen FIFO layer");
  });
}

test("an RM stock-in with a cost posts, layer cost rounded to whole sen", async () => {
  const db = makeDb();
  const res = await post(db, { type: "RM", itemId: "rm-1", qtyDelta: 5, unitCostSen: 1250.4, reason: "FOUND" });
  assert.equal(res.status, 201, await res.clone().text());
  const ins = layerInsert(db);
  assert.ok(ins, "the FIFO layer is written");
  assert.equal(ins.b[6], 1250, "unitCostSen is integer sen");
});

test("an RM stock-out still needs no operator cost (FIFO prices it)", async () => {
  const db = makeDb();
  const res = await post(db, { type: "RM", itemId: "rm-1", qtyDelta: -1, reason: "WRITE_OFF" });
  assert.notEqual(res.status, 400, await res.clone().text());
});

test("a WIP stock-in needs no cost (no FIFO layer, no cost source)", async () => {
  const db = makeDb();
  const res = await post(db, { type: "WIP", itemId: "wip-1", qtyDelta: 2, reason: "FOUND" });
  assert.notEqual(res.status, 400, await res.clone().text());
});

test("the page labels RM by `description`, lists ACTIVE only, and takes cost in RM", () => {
  const page = readFileSync(resolve(process.cwd(), "src/pages/inventory/adjustments.tsx"), "utf8");
  assert.ok(page.includes('"/api/raw-materials?status=ACTIVE"'));
  assert.ok(page.includes("{r.itemCode} — {r.description}"));
  assert.doesNotMatch(page, /\br\.itemName\b|\br\.unitCostSen\b/, "fields GET /api/raw-materials never sends");
  assert.ok(page.includes("<MoneyInput"), "Unit Cost is typed in RM, not raw sen");
});
