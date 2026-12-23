// ---------------------------------------------------------------------------
// Packing lists follow the salesperson scope (#1663 rule).
//
// Staging 2026-12-02: a SALES user's Packing List tab showed all 143 lists of
// every customer, with revenue, cost and Dispatch / Edit / Delete. A list has
// no customer of its own; it is someone else's when any member DO / CN is.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { foreignPackingListMask } from "../src/api/lib/customer-scope.ts";

const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8");

// cust-OTHER belongs to another salesperson; cust-MINE to me; do-free has no customer.
const MEMBERS = { "do-other": "cust-OTHER", "do-mine": "cust-MINE", "do-free": null };

function ctx(role, { failLookup = false } = {}) {
  let queries = 0;
  const c = {
    get: (k) => (k === "userRole" ? role : k === "userId" ? "u-me" : undefined),
    var: {
      DB: {
        prepare: (sql) => ({
          bind: (...args) => ({
            all: async () => {
              queries++;
              if (sql.startsWith("SELECT id, name FROM customers")) {
                if (failLookup) throw new Error("db down");
                return { results: [{ id: "cust-OTHER", name: "Other Co" }] };
              }
              const ids = args.slice(0, -1);
              return { results: ids.filter((id) => id in MEMBERS).map((id) => ({ id, customerId: MEMBERS[id] })) };
            },
          }),
        }),
      },
    },
  };
  return { c, queries: () => queries };
}

const LISTS = [["do-mine"], ["do-mine", "do-other"], ["do-free"], ["do-other"], []];

test("a SALES user loses every list holding another salesperson's customer", async () => {
  const { c } = ctx("SALES");
  assert.deepEqual(
    await foreignPackingListMask(c, "delivery_orders", "org", LISTS),
    [false, true, false, true, false],
  );
});

test("a failed owner lookup hides everything", async () => {
  const { c } = ctx("SALES", { failLookup: true });
  assert.deepEqual(await foreignPackingListMask(c, "delivery_orders", "org", LISTS), LISTS.map(() => true));
});

test("admin and other unscoped roles see every list, with no lookup", async () => {
  for (const role of ["SUPER_ADMIN", "ADMIN", "OFFICE", "FINANCE"]) {
    const { c, queries } = ctx(role);
    assert.deepEqual(await foreignPackingListMask(c, "consignment_notes", "org", LISTS), LISTS.map(() => false));
    assert.equal(queries(), 0, `${role} must not cost a query`);
  }
});

test("both packing-list routes apply the mask on list, detail, create and delete", () => {
  for (const [file, table] of [
    ["src/api/routes/packing-lists.ts", "delivery_orders"],
    ["src/api/routes/cn-packing-lists.ts", "consignment_notes"],
  ]) {
    const src = read(file);
    const handler = (start) => {
      const i = src.indexOf(start);
      assert.ok(i >= 0, `${file}: ${start} not found`);
      const next = src.indexOf("\napp.", i + 1);
      return src.slice(i, next < 0 ? undefined : next);
    };
    const call = `foreignPackingListMask(c, "${table}"`;
    for (const h of ['app.get("/", async', 'app.get("/:id", async', 'app.post("/", async', 'app.delete("/:id", async']) {
      assert.ok(handler(h).includes(call), `${file}: ${h} is not scoped`);
    }
    if (table === "delivery_orders") {
      assert.ok(handler('app.get("/:id/qr-token", async').includes(call), "PL QR token is not scoped");
    }
  }
});
