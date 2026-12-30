// "Load all history" on /production asked for the list WITHOUT excludeCompleted ("Show older"
// replaced it on 2026-12-27; pages opened before that, and other callers, still ask). On prod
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
  itemCategory: "SOFA",
  targetEndDate: "2026-12-31",
}));
const cardsFor = (poId) =>
  ["FAB_CUT", "FOAM"].map((dept, sequence) => ({
    id: `${poId}-${dept}`,
    productionOrderId: poId,
    departmentCode: dept,
    sequence,
    status: "COMPLETED",
    dueDate: dept === "FOAM" ? "2026-12-20" : null,
    completedDate: "2026-12-21",
    wipType: dept === "FOAM" ? "SOFA_BASE" : null,
    wipQty: 2,
    productionTimeMinutes: 30,
    estMinutes: 25,
    wipLabel: "Base",
    pic1Name: "A",
  }))
  .reverse(); // the page expects them by sequence, whatever order the database gives

let failWhen = () => false; // (sql, nth job-card query) => throw?
let cardQueries = 0;
let queries = [];
let deadStock = []; // rows of dead_stock_orders
let cardReads = []; // the order ids each job-card query asks for

const db = {
  prepare(sql) {
    let args = [];
    const rows = () => {
      queries.push(sql);
      assert.equal(args.length, sql.split("?").length - 1, `one bind per placeholder:\n${sql}`);
      if (/^SELECT .* FROM job_cards/.test(sql)) cardQueries++;
      if (failWhen(sql, cardQueries)) throw new Error("db down");
      if (/FROM customers WHERE salesperson_user_id/.test(sql)) return [{ id: "c-theirs", name: "Theirs" }];
      if (/^SELECT \* FROM production_orders WHERE/.test(sql)) return ORDERS.slice(0, Number(/ LIMIT (\d+)$/.exec(sql)?.[1] ?? ORDERS.length));
      if (/^SELECT \* FROM piece_pics/.test(sql)) return [{ id: 1, jobCardId: "po-1200-FOAM", pieceNo: 1, pic1Id: "w1" }];
      if (/^SELECT .* FROM job_cards/.test(sql)) {
        const ids = args.filter((a) => String(a).startsWith("po-"));
        cardReads.push(ids);
        const cards = (ids.length ? ids : ORDERS.map((o) => o.id)).flatMap(cardsFor);
        const cols = sql.match(/^SELECT (.*?) FROM/)[1].split(", ");
        return cols[0] === "*" ? cards : cards.map((j) => Object.fromEntries(cols.map((k) => [k, j[k]])));
      }
      if (/FROM dead_stock_orders WHERE/.test(sql)) return deadStock;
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

async function get(query, { role = "OFFICE", fail = () => false, maxString = 1_000_000 } = {}) {
  failWhen = fail;
  cardQueries = 0;
  queries = [];
  cardReads = [];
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
    if (s && s.length > maxString) throw new RangeError("Invalid string length");
    return s;
  };
  try {
    const res = await app.request(`/api/production-orders${query}`, {}, {});
    return { status: res.status, text: await res.text() };
  } finally {
    JSON.stringify = real;
  }
}

// "" and its excludeCompleted twin: the list with no fields.
for (const query of ["?fields=minimal", "?fields=minimal&dept=FAB_CUT", "", "?excludeCompleted=true"]) {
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

test("the list without fields keeps each card's scanned pieces and every order field", async () => {
  const { text } = await get("");
  const last = JSON.parse(text).data.at(-1);
  assert.equal(last.id, "po-1200");
  assert.ok("notes" in last, "the full shape, not the short one");
  assert.deepEqual(last.jobCards.map((j) => j.departmentCode), ["FAB_CUT", "FOAM"]);
  assert.deepEqual(last.jobCards.map((j) => j.piecePics?.length), [undefined, 1]);
});

// Prod 2026-12-25: the Wood Cut tab read every card its orders ever had (80,547 rows a hit)
// and the Worker ran out of memory. Only the listed orders' cards may be read, 500 orders at a time.
for (const query of ["&dept=WOOD_CUT", "&dept=FAB_CUT", "", "&include=jobCards-lite"]) {
  test(`the open list ${query} reads cards only for the orders it returns, in batches`, async () => {
    // These lists are cached whole, so they are one string by design.
    const { text } = await get(`?fields=minimal&excludeCompleted=true${query}`, { maxString: Infinity });
    assert.equal(JSON.parse(text).total, ORDERS.length);
    assert.deepEqual(cardReads.map((ids) => ids.length), [500, 500, 201]);
    assert.deepEqual(new Set(cardReads.flat()), new Set(ORDERS.map((o) => o.id)));
  });
}

// Prod 2026-12-28: the form asked for every order with every card, 104 MB and 10.6 s, to show a number and a name.
test("the phone's Delivery Order form gets its orders without reading a job card", async () => {
  const forms = readFileSync(new URL("../src/pages/m/config/forms.ts", import.meta.url), "utf8");
  const query = /optionsUrl: "\/api\/production-orders([^"]*)"/.exec(forms)[1];
  const { status, text } = await get(query);
  assert.equal(status, 200);
  const { data } = JSON.parse(text);
  assert.deepEqual([data.length, data[0].id, data[0].poNo, data[0].customerName], [1201, "po-0", "PO-0", "Theirs"]);
  assert.equal(cardQueries, 0);
});

test("a scoped read and a search ask only for the cards of the orders they return", async () => {
  await get("?fields=minimal&dept=FAB_SEW&scope=po-1,po-2", { maxString: Infinity });
  assert.deepEqual(cardReads.map((ids) => ids.length), [500, 500, 201]);
  const found = JSON.parse((await get("?fields=minimal&dept=FAB_SEW&q=po-1", { maxString: Infinity })).text);
  assert.equal(found.truncated, true);
  assert.deepEqual(cardReads.map((ids) => ids.length), [found.limit + 1]);
});

test("a salesperson gets the full history without the other salesperson's orders", async () => {
  const { status, text } = await get("?fields=minimal", { role: "SALES" });
  assert.equal(status, 200, text.slice(0, 200));
  const body = JSON.parse(text);
  assert.equal(body.total, 601);
  assert.equal(body.data.length, 601);
  assert.ok(body.data.every((o) => o.customerName === "Mine"));
});

const OVERVIEW_CARD = ["id", "departmentCode", "status", "dueDate", "expectedDueDate", "completedDate", "wipType", "wipQty", "productionTimeMinutes", "estMinutes"];
for (const role of ["OFFICE", "SALES"]) {
  test(`cards=overview is the same history with only the Overview's card fields (${role})`, async () => {
    const full = JSON.parse((await get("?fields=minimal", { role })).text);
    const short = JSON.parse((await get("?fields=minimal&cards=overview", { role })).text);
    const pick = (j) => Object.fromEntries(OVERVIEW_CARD.filter((k) => k in j).map((k) => [k, j[k]]));
    assert.ok(full.data[0].jobCards[0].expectedDueDate, "the fixture must have a computed date to compare");
    assert.ok("wipLabel" in full.data[0].jobCards[0]);
    assert.equal(short.total, full.total);
    assert.equal(short.data.length, full.data.length);
    // One order at a time: a failed compare of the whole list takes over a minute to print.
    full.data.forEach((o, i) => assert.deepEqual(short.data[i], { ...o, jobCards: o.jobCards.map(pick) }));
    assert.ok(!queries.some((q) => /piece_pics|bom_templates/i.test(q)), "piece counts and BOMs feed no Overview field");
  });
}

test("the Overview's short cards keep the dead-stock marks, or a step filled from stock shows no day", async () => {
  deadStock = [{ poId: "po-3", inUse: 0, createdAt: "2026-12-24T04:00:00.000Z" }];
  try {
    const marks = async (query) => JSON.parse((await get(query)).text).data.map((o) => o.jobCards.map((j) => [j.fromSpare, j.fromSpareOn]));
    const full = await marks("?fields=minimal");
    assert.equal(full.flat().filter(([, on]) => on === "2026-12-24").length, 2, "the fixture must have marked cards to compare");
    assert.equal(JSON.stringify(await marks("?fields=minimal&cards=overview")), JSON.stringify(full));
  } finally {
    deadStock = [];
  }
});

test("a department list ignores cards=overview, because its sheet draws every field", async () => {
  const plain = await get("?fields=minimal&dept=FAB_CUT");
  const asked = await get("?fields=minimal&dept=FAB_CUT&cards=overview");
  assert.equal(asked.text, plain.text);
});

test("a database that is down from the start answers 5xx, not a broken 200", async () => {
  const { status } = await get("?fields=minimal", {
    fail: (sql) => /^SELECT \* FROM production_orders WHERE/.test(sql),
  });
  assert.ok(status >= 500, `got ${status}`);
});

test("a database that dies halfway cuts the reply off instead of ending it as valid JSON", async () => {
  for (const query of ["?fields=minimal", "?fields=minimal&cards=overview"])
    await assert.rejects(get(query, { fail: (_sql, nth) => nth >= 2 }), /db down/);
});

// "Clear all" only resets filters; a separate button asks for finished orders, and only
// its first click clears the filters.
test("Clear all does not ask for finished orders; Show older does", () => {
  const page = readFileSync(new URL("../src/pages/production/index.tsx", import.meta.url), "utf8");
  assert.match(page, /const olderShown = showOlder && !serverSearch;/);
  assert.match(page, /onClick=\{clearEveryFilter\}/);
  assert.match(page, /if \(olderShown\) return void showMoreOlder\(\);\s*clearEveryFilter\(\);\s*(?:\/\/[^\n]*\s*)*startTransition\(\(\) => setShowOlder\(true\)\);/);
  assert.match(page, /const clearEveryFilter = \(\) => \{[^;]*?setShowOlder\(false\);/);
  assert.equal((page.match(/setShowOlder\(true\)/g) ?? []).length, 1);
});

// A packed order has no field names left for the filter on the reply to go by.
test("a salesperson's Planning lists hold the own customers' orders only", async () => {
  const ask = async (part, role) => JSON.parse((await get(`?fields=minimal&include=jobCards-lite&excludeCompleted=true&planning=${part}`, { role, maxString: Infinity })).text);
  for (const part of ["load", "people", "tracker"]) {
    const [all, own] = [await ask(part, "OFFICE"), await ask(part, "SALES")];
    assert.deepEqual([all.total, all.data.length, own.total, own.data.length], [1201, 1201, 601, 601], part);
    assert.doesNotMatch(JSON.stringify(own), /Theirs/);
  }
  assert.match(JSON.stringify(await ask("people", "OFFICE")), /Theirs/);
});
