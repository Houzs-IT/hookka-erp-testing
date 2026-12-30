// Fab Sew stickers printed from the Fab Cut sheet: the visible orders are asked
// for 200 at a time, a part that fails stops the print, and the stickers are the
// ones a single request gave. All orders here are invented.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fetchScopedOrders, loadFabSewOrders } from "../src/pages/production/fab-sew-orders.ts";
import { buildBaseRows, buildOnePickerEntry } from "../src/pages/production/baserows-core.ts";
import { stickersForDeptRows } from "../src/lib/jobcard-stickers.ts";

const hex = (n) => ((n * 2654435761) >>> 0).toString(16).padStart(8, "0");

/** `n` orders as the sheet shows them. Every third is a sofa of three pieces (two of its siblings are not on the sheet) plus a line in another fabric. */
function factory(n) {
  const all = [];
  const visible = new Set();
  let serial = 0;
  const order = (so, line, over) => {
    const id = `po-${hex(++serial)}`;
    const piece = over.productCode.split("-").slice(1).join("-") || "HB";
    all.push({
      id, poNo: `SO-T-${so}-0${line}`, companySOId: `SO-T-${so}`, salesOrderId: `so-${so}`, customerName: "Test Customer",
      quantity: 1, status: "IN_PROGRESS",
      createdAt: new Date(Date.UTC(2026, 10, 1) + (so % 350) * 60_000).toISOString(), // many share a minute
      jobCards: [{
        id: `jc-${id}`, departmentCode: "FAB_SEW", wipType: over.itemCategory === "SOFA" ? "SOFA_BASE" : "BEDFRAME_HB",
        wipKey: `${over.productCode}::0::${piece}`, wipLabel: piece, wipQty: 1, status: "WAITING", sequence: 2,
      }],
      ...over,
    });
    return id;
  };
  for (let so = 0; so < n; so++) {
    if (so % 3) {
      visible.add(order(so, 1, { itemCategory: "BEDFRAME", productCode: "TB1", fabricCode: "F1" }));
      order(so, 2, { itemCategory: "BEDFRAME", productCode: "TB2", fabricCode: "F1" }); // not on the sheet: no sticker
    } else {
      visible.add(order(so, 1, { itemCategory: "SOFA", productCode: "T55-1A(LHF)", fabricCode: "F1" }));
      order(so, 2, { itemCategory: "SOFA", productCode: "T55-1A(RHF)", fabricCode: "F1" });
      order(so, 3, { itemCategory: "SOFA", productCode: "T55-CNR", fabricCode: "F1" });
      order(so, 4, { itemCategory: "SOFA", productCode: "T55-1NA", fabricCode: "F2" });
    }
  }
  return { all, visible };
}

/** The server's scope rule and its order: created_at DESC, id DESC. */
function server(all, { failAt = 0, broken } = {}) {
  const sorted = [...all].sort((a, b) => (a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? 1 : -1) : a.id < b.id ? 1 : -1));
  const urls = [];
  const ask = async (url) => {
    urls.push(url);
    if (urls.length === failAt) return broken();
    const tokens = new Set(new URL(url, "http://x").searchParams.get("scope").split(","));
    const data = sorted.filter((o) => ["id", "poNo", "companySOId", "salesOrderId"].some((k) => tokens.has(o[k])));
    return Response.json({ success: true, data });
  };
  const sizes = () => urls.map((u) => new URL(u, "http://x").searchParams.get("scope").split(",").length);
  return { ask, urls, sizes, sorted };
}

const stickers = (orders) => {
  const rows = buildBaseRows(orders, new Map(orders.map((o) => [o.id, buildOnePickerEntry(o)])), "full", "FAB_SEW", "2026-12-27")
    .filter((r) => r._deptCode === "FAB_SEW");
  return stickersForDeptRows(rows, new Map(orders.map((o) => [o.id, o.poNo])), "FAB_SEW", { keyPrefix: "fabsew:", baseUrl: "https://erp.example" });
};

/** What the page did before: one request for the rows, one for the sofas' groups, then the same recipe. */
function before(sorted, visible) {
  const all = sorted.filter((o) => visible.has(o.id));
  const groups = new Set(all.filter((o) => o.itemCategory === "SOFA").map((o) => o.companySOId));
  const seen = new Set(all.map((o) => o.id));
  all.push(...sorted.filter((o) => groups.has(o.companySOId) && !seen.has(o.id)));
  const wanted = new Set(visible);
  for (const a of all.filter((o) => visible.has(o.id) && o.itemCategory === "SOFA")) {
    for (const s of all) {
      if (s.companySOId === a.companySOId && s.fabricCode === a.fabricCode && s.productCode.split("-")[0] === a.productCode.split("-")[0]) wanted.add(s.id);
    }
  }
  return all.filter((o) => wanted.has(o.id));
}

for (const n of [1, 199, 200, 201, 900]) {
  test(`${n} visible rows: the same stickers, in the same order, 200 ids a request`, async () => {
    const { all, visible } = factory(n);
    assert.equal(visible.size, n);
    const s = server(all);
    const got = stickers(await loadFabSewOrders(visible, s.ask));
    const sofas = Math.ceil(n / 3);
    assert.equal(got.length, n + sofas * 2, "every row, and both hidden pieces of every sofa");
    assert.equal(JSON.stringify(got), JSON.stringify(stickers(before(s.sorted, visible))));
    assert.equal(s.urls.length, Math.ceil(n / 200) + Math.ceil(sofas / 200));
    assert.ok(s.sizes().every((k) => k >= 1 && k <= 200));
    assert.ok(s.urls.every((u) => /&scope=./.test(u) && u.length < 5000), "never the list of all orders, never an over-long address");
  });
}

const FAILURES = {
  "a refused address": () => new Response("Request-URI Too Large", { status: 414 }),
  "a server error": () => Response.json({ success: false, error: "x" }, { status: 500 }),
  "a refusal inside a 200": () => Response.json({ success: false }),
  "a broken connection": () => { throw new TypeError("Failed to fetch"); },
  "an empty answer": () => Response.json({ success: true, data: [] }),
};
for (const [what, broken] of Object.entries(FAILURES)) {
  test(`${what} in one of the parts gives no orders at all`, async () => {
    const { all, visible } = factory(900);
    const s = server(all, { failAt: 3, broken });
    await assert.rejects(loadFabSewOrders(visible, s.ask));
    assert.ok(s.urls.every((u) => /&scope=./.test(u)), "and does not fall back to every order");
  });
}

test("a failing sibling part gives no orders either", async () => {
  const { all, visible } = factory(900);
  const s = server(all, { failAt: 6, broken: FAILURES["a server error"] });
  await assert.rejects(loadFabSewOrders(visible, s.ask));
  assert.equal(s.urls.length <= 7 && s.urls.length >= 6, true);
});

test("no ids: nothing is asked", async () => {
  const s = server([]);
  assert.deepEqual(await fetchScopedOrders([], s.ask), []);
  assert.equal(s.urls.length, 0);
});

test("the page: a failure says so, prints nothing, and the bare list is gone", () => {
  const page = readFileSync(new URL("../src/pages/production/index.tsx", import.meta.url), "utf8");
  const fn = page.slice(page.indexOf("const loadFabSewStickers = useCallback("), page.indexOf("const handlePrintJobCardStickers = useCallback("));
  assert.match(fn, /await loadFabSewOrders\(poIds\);[\s\S]{0,160}toast\.error\("Could not load these orders\. Try again\."\);\s*return \[\];/);
  assert.doesNotMatch(fn, /fetch\(/);
});
