// BUG-2026-12-25-956: the return list read the items once per return, and
// GET /do-items was registered after GET /:id, so it always answered 404.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { Hono } from "hono";

const header = (n) => ({ id: `dr-${n}`, returnNo: `DR-${n}`, status: "OPEN" });
const item = (n, drId) => ({ id: `it-${n}`, deliveryReturnId: drId, productCode: `P${n}`, quantity: 1 });

function fakeDb({ headers = [], items = [] } = {}) {
  const log = [];
  return {
    log,
    async batch(stmts) {
      return stmts.map(() => ({ results: [] }));
    },
    prepare(sql) {
      const s = sql.replace(/\s+/g, " ").trim();
      log.push(s);
      let args = [];
      const rows = () => {
        if (/FROM delivery_returns WHERE org_id = \?/.test(s)) return headers;
        if (/FROM delivery_return_items WHERE delivery_return_id IN/.test(s))
          return items.filter((i) => args.includes(i.deliveryReturnId));
        if (/FROM delivery_return_items WHERE delivery_return_id = \?$/.test(s))
          return items.filter((i) => i.deliveryReturnId === args[0]);
        if (/FROM delivery_order_items WHERE deliveryOrderId = \?$/.test(s))
          return [
            { doItemId: "di-1", productionOrderId: "po-1", productCode: "P1", quantity: 3 },
            { doItemId: "di-2", productionOrderId: "po-2", productCode: "P2", quantity: 1 },
          ];
        if (/GROUP BY dri\.production_order_id$/.test(s)) return [{ poId: "po-1", qty: 2 }];
        return [];
      };
      const stmt = {
        bind(...a) {
          args = a;
          return stmt;
        },
        async run() {
          return { success: true, meta: { changes: 0 } };
        },
        async all() {
          return { results: rows() };
        },
        async first() {
          if (/FROM delivery_returns WHERE id = \?$/.test(s)) return headers.find((h) => h.id === args[0]) ?? null;
          return null;
        },
      };
      return stmt;
    },
  };
}

async function mount(db) {
  const { default: drApp } = await import("../src/api/routes/delivery-returns.ts");
  const root = new Hono();
  root.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "test-user");
    c.set("orgId", "org-test");
    await next();
  });
  root.route("/", drApp);
  return root;
}
const itemReads = (db) => db.log.filter((s) => /^SELECT .* FROM delivery_return_items WHERE/.test(s));

test("the list reads the items of all returns in one query", async () => {
  const db = fakeDb({
    headers: [header(1), header(2), header(3)],
    items: [item(1, "dr-1"), item(2, "dr-1"), item(3, "dr-2"), item(4, "dr-2"), item(5, "dr-2")],
  });
  const res = await (await mount(db)).request("/");
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(itemReads(db).length, 1);
  assert.equal(j.total, 3);
  assert.deepEqual(
    j.data.map((r) => [r.id, r.items.map((i) => i.id)]),
    [["dr-1", ["it-1", "it-2"]], ["dr-2", ["it-3", "it-4", "it-5"]], ["dr-3", []]],
  );
  // same shape as the one-return detail
  const detail = await (await (await mount(db)).request("/dr-1")).json();
  const { creditNoteNo, ...same } = detail.data;
  assert.equal(creditNoteNo, "");
  assert.deepEqual(j.data[0], same);
});

test("an empty list reads no items", async () => {
  const db = fakeDb();
  const j = await (await (await mount(db)).request("/")).json();
  assert.deepEqual(j.data, []);
  assert.equal(itemReads(db).length, 0);
});

test("do-items answers with what is still returnable, and /:id still works", async () => {
  const db = fakeDb({ headers: [header(1)] });
  const app = await mount(db);
  const res = await app.request("/do-items?doId=do-1");
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.deepEqual(j.data.map((i) => i.returnableQty), [1, 1]);
  assert.equal((await app.request("/do-items")).status, 400);
  const detail = await (await app.request("/dr-1")).json();
  assert.equal(detail.data.id, "dr-1");
});

test("no route folder file hides a fixed GET path behind an earlier parameter path", () => {
  const dir = new URL("../src/api/routes/", import.meta.url);
  const hidden = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    const src = readFileSync(new URL(file, dir), "utf8");
    const paths = [...src.matchAll(/^app\.get\(\s*["'`]([^"'`]+)["'`]/gm)].map((m) => m[1]);
    paths.forEach((p, i) => {
      if (p.includes(":")) return;
      const parts = p.split("/");
      const earlier = paths.slice(0, i).find((q) => {
        const qp = q.split("/");
        return qp.length === parts.length && qp.every((seg, k) => seg.startsWith(":") || seg === parts[k]);
      });
      if (earlier) hidden.push(`${file}: ${p} behind ${earlier}`);
    });
  }
  assert.deepEqual(hidden, []);
});
