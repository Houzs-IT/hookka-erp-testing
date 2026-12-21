// ---------------------------------------------------------------------------
// packing-list-edit.test.mjs — owner 2026-12-21: "我要 edit packing list 里面的
// listing". PUT /api/packing-lists/:id {doIds} changes which delivery orders are on
// a list: only DOs that have not left, none on another list, never empty, totals
// recomputed. Runs the real route against a small DB stub.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* native type stripping */
}

const DOS = {
  a: { id: "a", doNo: "DO-1", status: "DRAFT", totalItems: 3, totalM3: 1.5 },
  b: { id: "b", doNo: "DO-2", status: "DRAFT", totalItems: 4, totalM3: 2 },
  c: { id: "c", doNo: "DO-3", status: "DRAFT", totalItems: 5, totalM3: 0.5 },
  gone: { id: "gone", doNo: "DO-4", status: "LOADED", totalItems: 1, totalM3: 1 },
  elsewhere: { id: "elsewhere", doNo: "DO-5", status: "DRAFT", totalItems: 1, totalM3: 1 },
};
function makeDb(listDos = ["a", "b"]) {
  const st = { list: [...listDos], updated: null };
  const prepare = (sql) => {
    const s = sql.replace(/\s+/g, " ").trim();
    let bound = [];
    const o = {
      bind(...x) {
        bound = x;
        return o;
      },
      async first() {
        if (/FROM packing_lists WHERE id = \? AND org_id = \?/i.test(s)) return bound[0] === "pl-1" ? { id: "pl-1", packingNo: "PL-1", doIds: JSON.stringify(st.list) } : null;
        return null;
      },
      async all() {
        if (/FROM delivery_orders WHERE id IN/i.test(s)) return { results: bound.slice(0, -1).map((i) => DOS[i]).filter(Boolean) };
        if (/FROM packing_lists WHERE org_id = \?/i.test(s))
          return { results: [{ id: "pl-1", packingNo: "PL-1", doIds: JSON.stringify(st.list) }, { id: "pl-2", packingNo: "PL-2", doIds: JSON.stringify(["elsewhere"]) }] };
        return { results: [] };
      },
      async run() {
        if (/^UPDATE packing_lists SET do_ids/i.test(s)) {
          const [doIds, stopCount, totalUnits, totalM3] = bound;
          st.updated = { doIds: JSON.parse(doIds), stopCount, totalUnits, totalM3 };
          st.list = JSON.parse(doIds);
        }
        return { meta: { changes: 1 } };
      },
    };
    return o;
  };
  return { st, db: { prepare, batch: async (l) => Promise.all(l.map((x) => x.run())) } };
}
async function appFor(db, role = "SUPER_ADMIN") {
  const mod = await import("../src/api/routes/packing-lists.ts");
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("userRole", role);
    c.set("userId", "u1");
    c.set("orgId", "org-1");
    await next();
  });
  app.route("/", mod.default);
  return app;
}
const put = (app, id, doIds) => app.request(`/${id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ doIds }) });

test("add one and drop one: the list and its totals are recomputed", async () => {
  const { st, db } = makeDb();
  const r = await put(await appFor(db), "pl-1", ["a", "c"]);
  assert.equal(r.status, 200);
  assert.deepEqual(st.updated, { doIds: ["a", "c"], stopCount: 2, totalUnits: 8, totalM3: 2 });
});

test("refused: empty list, a DO that already left, a DO on another list, an unknown DO, a missing list, no permission", async () => {
  const { st, db } = makeDb();
  const app = await appFor(db);
  assert.equal((await put(app, "pl-1", [])).status, 400);
  assert.equal((await put(app, "pl-1", ["a", "b", "gone"])).status, 409);
  assert.equal((await put(app, "pl-1", ["a", "elsewhere"])).status, 409);
  assert.equal((await put(app, "pl-1", ["a", "nope"])).status, 400);
  assert.equal((await put(app, "pl-x", ["a"])).status, 404);
  assert.equal(st.updated, null);
  assert.ok([401, 403].includes((await put(await appFor(db, "WORKER"), "pl-1", ["a"])).status));
  // a DO that already left cannot be taken off either
  const left = makeDb(["a", "gone"]);
  assert.equal((await put(await appFor(left.db), "pl-1", ["a"])).status, 409);
});

test("the screens: tick several to add, remove with one press, Edit DO on the full page, converted rows leave at once", () => {
  const read = (f) => readFileSync(new URL(`../src/pages/delivery/${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const index = read("index.tsx");
  assert.match(index, /function AddDosPicker/);
  assert.match(index, /Add selected \(/);
  assert.match(index, /Remove \{pickedRemove\.size\}/);
  assert.match(index, /searchParams?|get\("editDO"\)/);
  assert.match(index, /dropConverted\(poIds\)/);
  assert.match(index, /justConvertedRef\.current\]\)/);
  assert.match(read("detail.tsx"), /\/delivery\?editDO=/);
});
