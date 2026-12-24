// "Clear all" on /production asks for the list WITHOUT excludeCompleted. On prod
// (2026-12-24: 7,851 orders, 105,093 job cards) that 500'd with
// `RangeError: Invalid string length`: the whole reply was built as one string.
// The engine limit is faked here by capping what JSON.stringify may return.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";

const { default: productionOrders } = await import("../src/api/routes/production-orders.ts");

const ORDERS = Array.from({ length: 1201 }, (_, i) => ({
  id: `po-${i}`,
  poNo: `PO-${i}`,
  status: "COMPLETED",
  orgId: "hookka",
  quantity: 1,
}));
const cardsFor = (poId) =>
  ["FAB_CUT", "FOAM"].map((dept, sequence) => ({
    id: `${poId}-${dept}`,
    productionOrderId: poId,
    departmentCode: dept,
    sequence,
    status: "COMPLETED",
  }));

const db = {
  prepare(sql) {
    let args = [];
    const rows = () => {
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

async function get(query) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "hookka");
    await next();
  });
  app.route("/", productionOrders);

  const real = JSON.stringify;
  JSON.stringify = (...a) => {
    const s = real(...a);
    if (s && s.length > 1_000_000) throw new RangeError("Invalid string length");
    return s;
  };
  try {
    const res = await app.request(`/${query}`, {}, {});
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
