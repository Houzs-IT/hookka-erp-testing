// "Load all history" on /production asks for the list WITHOUT excludeCompleted. On prod
// (2026-12-24: 7,851 orders, 105,093 job cards) that 500'd with
// `RangeError: Invalid string length`: the whole reply was built as one string.
// The engine limit is faked here by capping what JSON.stringify may return.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";

const { default: productionOrders } = await import("../src/api/routes/production-orders.ts");
const { customerScopeMiddleware } = await import("../src/api/lib/customer-scope.ts");

const ORDERS = Array.from({ length: 1201 }, (_, i) => ({
  id: `po-${i}`,
  poNo: `PO-${i}`,
  status: "COMPLETED",
  orgId: "hookka",
  quantity: 1,
  // The first 600 belong to another salesperson's customer: a whole batch and part of the next.
  customerName: i < 600 ? "Theirs" : "Mine",
}));
const cardsFor = (poId) =>
  ["FAB_CUT", "FOAM"].map((dept, sequence) => ({
    id: `${poId}-${dept}`,
    productionOrderId: poId,
    departmentCode: dept,
    sequence,
    status: "COMPLETED",
  }));

let failWhen = () => false; // (sql, nth job-card query) => throw?
let cardQueries = 0;

const db = {
  prepare(sql) {
    let args = [];
    const rows = () => {
      if (/^SELECT \* FROM job_cards/.test(sql)) cardQueries++;
      if (failWhen(sql, cardQueries)) throw new Error("db down");
      if (/FROM customers WHERE salesperson_user_id/.test(sql)) return [{ id: "c-theirs", name: "Theirs" }];
      if (/^SELECT \* FROM production_orders WHERE/.test(sql)) return ORDERS;
      if (/^SELECT \* FROM job_cards/.test(sql)) {
        const ids = args.filter((a) => String(a).startsWith("po-"));
        return (ids.length ? ids : ORDERS.map((o) => o.id)).flatMap(cardsFor);
      }
      if (/FROM piece_pics/.test(sql)) return [{ jobCardId: "po-1200-FOAM", piecesDone: 1 }];
      return [];
    };
    const stmt = {
      bind: (...a) => ((args = a), stmt),
      all: async () => ({ results: rows() }),
      first: async () => null,
      run: async () => ({ success: true }),
    };
    return stmt;
  },
  exec: async () => {},
  batch: async () => [],
};

async function get(query, { role = "OFFICE", fail = () => false } = {}) {
  failWhen = fail;
  cardQueries = 0;
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "hookka");
    c.set("userRole", role);
    c.set("userId", "u1");
    await next();
  });
  app.use("*", customerScopeMiddleware);
  app.route("/api/production-orders", productionOrders);

  const real = JSON.stringify;
  JSON.stringify = (...a) => {
    const s = real(...a);
    if (s && s.length > 1_000_000) throw new RangeError("Invalid string length");
    return s;
  };
  try {
    const res = await app.request(`/api/production-orders${query}`, {}, {});
    return { status: res.status, text: await res.text() };
  } finally {
    JSON.stringify = real;
  }
}

for (const query of ["?fields=minimal", "?fields=minimal&dept=FAB_CUT"]) {
  test(`full history list ${query} returns every order`, async () => {
    const { status, text } = await get(query);
    assert.equal(status, 200, text.slice(0, 200));
    const body = JSON.parse(text);
    assert.equal(body.success, true);
    assert.equal(body.total, ORDERS.length);
    assert.equal(body.data.length, ORDERS.length);
    assert.equal(new Set(body.data.map((o) => o.id)).size, ORDERS.length);
    assert.ok(body.data.every((o) => o.jobCards.length === 2), "every order keeps its cards");
  });
}

test("a salesperson gets the full history without the other salesperson's orders", async () => {
  const { status, text } = await get("?fields=minimal", { role: "SALES" });
  assert.equal(status, 200, text.slice(0, 200));
  const body = JSON.parse(text);
  assert.equal(body.total, 601);
  assert.equal(body.data.length, 601);
  assert.ok(body.data.every((o) => o.customerName === "Mine"));
});

test("a database that is down from the start answers 5xx, not a broken 200", async () => {
  const { status } = await get("?fields=minimal", {
    fail: (sql) => /^SELECT \* FROM production_orders WHERE/.test(sql),
  });
  assert.ok(status >= 500, `got ${status}`);
});

test("a database that dies halfway cuts the reply off instead of ending it as valid JSON", async () => {
  await assert.rejects(get("?fields=minimal", { fail: (_sql, nth) => nth >= 2 }), /db down/);
});

// Loading the whole history takes ~18 s on prod (75.8 MB), so "Clear all" only
// resets filters; a separate button asks for the history.
test("Clear all does not ask for the whole history; Load all history does", () => {
  const page = readFileSync(new URL("../src/pages/production/index.tsx", import.meta.url), "utf8");
  assert.match(page, /const fullHistory = loadHistory && !serverSearch;/);
  assert.match(page, /onClick=\{clearEveryFilter\}/);
  assert.match(page, /clearEveryFilter\(\);\s*(?:\/\/[^\n]*\s*)*startTransition\(\(\) => setLoadHistory\(true\)\);/);
  assert.match(page, /const clearEveryFilter = \(\) => \{[^;]*?setLoadHistory\(false\);/);
  assert.equal((page.match(/setLoadHistory\(true\)/g) ?? []).length, 1);
});
