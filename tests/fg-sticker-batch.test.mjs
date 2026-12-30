// ---------------------------------------------------------------------------
// fg-sticker-batch.test.mjs — FG sticker loading / Print All speed
// (owner 2026-12-26: "show QR…load FG sticker 很久, print all 也要 load 很久").
//
//   1. POST /api/fg-units/generate-batch — the real handler over a small
//      stateful mock D1: one request returns the units of MANY orders plus
//      the sticker product fields and customer-SO numbers (replacing the
//      2-per-order + 1-per-SO fan-out). Input validation + grouping.
//   2. QR data-URL cache — getQRCodeDataURL memoises per (data,size,margin):
//      the same payload returns the SAME promise (no re-encode), different
//      payloads do not collide, and the encoded CONTENT is unchanged.
//   3. Structural: the sticker loader calls generate-batch; the print path
//      pre-generates QRs (prewarmQRCodeDataURLs) instead of the old blind
//      fixed 1500 ms timer; no per-sticker `await getQRCodeDataURL` runs
//      inside a serial loop (batch Promise.all / prewarm only).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
globalThis.fetch = async () => {
  throw new Error("network disabled");
};

const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { default: fgRoute } = await imp("src/api/routes/fg-units.ts");
const { getQRCodeDataURL, prewarmQRCodeDataURLs } = await imp("src/lib/qr-utils.ts");

// ---------------------------------------------------------------------------
// Mock D1 — answers exactly the queries the generate-batch handler issues.
// Orders already HAVE units (hasUnits=1) so planFgUnits plans nothing — the
// idempotent read-back path, which is what the sticker screens hit 99% of
// the time.
// ---------------------------------------------------------------------------
const baseOrder = (id, n, over = {}) => ({
  id, poNo: `PO-${n}`, salesOrderId: "so1", salesOrderNo: "SO-11", consignmentOrderId: null, companySOId: "SO-11", companyCOId: null,
  lineNo: n, customerName: "Cust A", productId: "prod1", productCode: "5530", productName: "Sofa 5530", quantity: 1,
  specialOrder: null, startDate: null, completedDate: null, orderHub: "KL", parentCustomerId: "cust1", hasUnits: 1, hasLot: 0, ...over,
});
const baseUnit = (id, poId, poNo, productCode, pieceNo, totalPieces, pieceName) => ({
  id, unitSerial: `${poNo}-${pieceNo}`, shortCode: `S${id}`, soId: "so1", soNo: "SO-11", soLineNo: 1,
  poId, poNo, productCode, productName: "x", unitNo: 1, totalUnits: 1,
  pieceNo, totalPieces, pieceName, customerName: "Cust A", customerHub: "KL",
  mfdDate: "2026-12-20", status: "PACKED", packerId: null, packerName: null, packedAt: null,
  loadedAt: null, deliveredAt: null, returnedAt: null, batchId: null,
  sourcePieceIndex: null, sourceSlotIndex: null, upholsteredBy: null, upholsteredByName: null,
  upholsteredAt: null, doId: null, resolvedHub: "KL", resolvedCustomer: "Cust A",
});

function makeDb(extra = {}) {
  const orders = [
    baseOrder("po1", 1),
    baseOrder("po2", 2, { productId: "prod2", productCode: "1030", productName: "Bed 1030" }),
    ...(extra.orders ?? []),
  ];
  const units = [
    baseUnit("u1", "po1", "PO-1", "5530", 1, 1, "Full Product"),
    baseUnit("u2", "po2", "PO-2", "1030", 1, 2, "HB"),
    baseUnit("u3", "po2", "PO-2", "1030", 2, 2, "Divan"),
    ...(extra.units ?? []),
  ];
  const products = [
    { id: "prod1", code: "5530", skuCode: "SKU-5530", sizeCode: "", fabricColor: "Grey", pieces: null, category: "SOFA" },
    { id: "prod2", code: "1030", skuCode: "SKU-1030", sizeCode: "Q", fabricColor: null, pieces: '{"count":2,"names":["HB","Divan"]}', category: "BEDFRAME" },
    ...(extra.products ?? []),
  ];
  const salesOrders = [{ id: "so1", customerSO: "", customerSOId: "CSO-77" }];
  function query(sql, b) {
    if (/FROM production_orders po/i.test(sql)) return orders.filter((o) => b.includes(o.id));
    if (/FROM fg_units fg/i.test(sql)) return units.filter((u) => b.includes(u.poId));
    if (/FROM products/i.test(sql)) return products.filter((p) => b.includes(p.id) || b.includes(p.code));
    if (/FROM sales_orders WHERE id IN/i.test(sql)) return salesOrders.filter((s) => b.includes(s.id));
    throw new Error(`mock db has no answer for: ${sql.slice(0, 120)}`);
  }
  function prepare(raw) {
    const sql = raw.trim().replace(/\s+/g, " ");
    let b = [];
    const s = {
      sql,
      bind: (...a) => ((b = a), s),
      first: async () => query(sql, b)[0] ?? null,
      all: async () => ({ results: query(sql, b) }),
      run: async () => ({ success: true, meta: { changes: 0 } }),
    };
    return s;
  }
  return {
    prepare,
    // freshAll routes SELECTs through db.batch — answer them with their rows.
    batch: async (stmts) =>
      Promise.all(stmts.map(async (s) => (/^\s*(SELECT|WITH)\b/i.test(s.sql ?? "") ? { success: true, ...(await s.all()) } : s.run()))),
  };
}

function mount(db, role = "SUPER_ADMIN") {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db);
    if (role) {
      c.set("userId", "u1");
      c.set("userRole", role);
    }
    c.set("orgId", "org-test");
    await next();
  });
  a.route("/", fgRoute);
  return a;
}

const post = (a, body) =>
  a.request("/generate-batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

test("generate-batch: one request returns many orders' units + sticker products + customer SOs", async () => {
  const a = mount(makeDb());
  const res = await post(a, { poIds: ["po1", "po2", "po2", "po-missing"] });
  assert.equal(res.status, 200);
  const { success, data } = await res.json();
  assert.equal(success, true);
  // Units of BOTH orders in one response, grouped client-side by poId.
  assert.deepEqual(data.units.map((u) => u.id), ["u1", "u2", "u3"]);
  assert.equal(data.units[1].poId, "po2");
  // Sticker product fields resolved per PO — pieces JSON parsed.
  assert.equal(data.products.po1.skuCode, "SKU-5530");
  assert.deepEqual(data.products.po2.pieces, { count: 2, names: ["HB", "Divan"] });
  // The customer's own SO number rides along (customerSOId preferred by the client).
  assert.deepEqual(data.salesOrders.so1, { customerSO: "", customerSOId: "CSO-77" });
  assert.deepEqual(data.notFound, ["po-missing"]);
  assert.deepEqual(data.errors, {});
  assert.equal(data.generated, false, "orders already had units — idempotent read-back");
});

test("generate-batch: input validation and gate", async () => {
  const a = mount(makeDb());
  assert.equal((await post(a, {})).status, 400);
  assert.equal((await post(a, { poIds: [] })).status, 400);
  assert.equal((await post(a, { poIds: Array.from({ length: 401 }, (_, i) => `po${i}`) })).status, 400);
  const denied = await post(mount(makeDb(), null), { poIds: ["po1"] });
  assert.ok([401, 403].includes(denied.status), "same fg-units:create gate as /generate/:poId");
});

test("generate-batch: 300 orders in ONE request, grouped and in read-back order", async () => {
  const n = 300;
  const ids = Array.from({ length: n }, (_, i) => `po${100 + i}`);
  const extra = {
    orders: ids.map((id, i) => baseOrder(id, 100 + i)),
    units: ids.map((id, i) => baseUnit(`u-${id}`, id, `PO-${100 + i}`, "5530", 1, 1, "Full Product")),
  };
  const a = mount(makeDb(extra));
  const res = await post(a, { poIds: ids });
  assert.equal(res.status, 200);
  const { data } = await res.json();
  assert.equal(data.units.length, n, "one unit per order — nothing missing, nothing doubled");
  assert.deepEqual(data.units.map((u) => u.id).slice(0, 3), ["u-po100", "u-po101", "u-po102"], "read-back order kept");
  assert.equal(Object.keys(data.products).length, n, "every order resolved its product");
  assert.deepEqual(data.notFound, []);
});

test("generate-batch: one order failing to plan does not stop the others", async () => {
  // Contradictory data that parsePieces throws on: a divan-only bedframe SKU
  // with a "Headboard Only" special order. hasUnits=0 forces planning.
  const extra = {
    orders: [baseOrder("po-err", 9, { productId: "prod-div", productCode: "DIVAN-K9", specialOrder: "Headboard Only", hasUnits: 0 })],
    products: [{ id: "prod-div", code: "DIVAN-K9", skuCode: null, sizeCode: "K", fabricColor: null, pieces: null, category: "BEDFRAME" }],
  };
  const a = mount(makeDb(extra));
  const res = await post(a, { poIds: ["po1", "po-err"] });
  assert.equal(res.status, 200, "the batch itself succeeds");
  const { data } = await res.json();
  assert.deepEqual(data.units.map((u) => u.id), ["u1"], "the healthy order's units still come back");
  assert.ok(data.errors["po-err"], "the failing order is reported per-PO");
  assert.match(data.errors["po-err"], /contradictory/i);
});

test("generate-batch: a dangling productId keeps the old no-product fallback (sticker parity)", async () => {
  // The old screen fetched GET /api/products/<productId>; a dangling id got a
  // 404 and the sticker printed its own fallbacks. The batch map must behave
  // the same — never silently switch to a code-matched catalog row.
  const extra = {
    orders: [baseOrder("po-dangle", 8, { productId: "prod-gone", productCode: "5530" })],
    units: [baseUnit("u8", "po-dangle", "PO-8", "5530", 1, 1, "Full Product")],
  };
  const a = mount(makeDb(extra));
  const res = await post(a, { poIds: ["po-dangle"] });
  const { data } = await res.json();
  assert.deepEqual(data.units.map((u) => u.id), ["u8"], "the unit still prints");
  assert.equal(data.products["po-dangle"], undefined, "no product entry — same fallback content as before");
});

test("QR data-URL cache: same payload+size is encoded once, content unchanged", async () => {
  const p1 = getQRCodeDataURL("https://erp.example/p/tok123", 120);
  const p2 = getQRCodeDataURL("https://erp.example/p/tok123", 120);
  assert.equal(p1, p2, "identical inputs return the SAME cached promise — no re-encode");
  const other = getQRCodeDataURL("https://erp.example/p/tok124", 120);
  assert.notEqual(p1, other, "different payloads never collide");
  const sized = getQRCodeDataURL("https://erp.example/p/tok123", 600);
  assert.notEqual(p1, sized, "different bitmap sizes are cached separately");
  const url = await p1;
  assert.ok(url.startsWith("data:image/png;base64,"), "encoded output is a PNG data URL as before");
  assert.equal(await p2, url);
  // Prewarm fills the same cache: afterwards the eager <QRImg> tree resolves
  // from memory instead of racing the print dialog.
  await prewarmQRCodeDataURLs(["https://erp.example/p/tokA", "https://erp.example/p/tokA", "https://erp.example/p/tokB"]);
  const warmed = getQRCodeDataURL("https://erp.example/p/tokA", 600);
  assert.equal(typeof (await warmed), "string");
});

test("prewarm: 1, 30 and 300 payloads all land in the cache; a repeat batch reuses it", async () => {
  const urls = (n) => Array.from({ length: n }, (_, i) => `https://erp.example/p/bulk${i}`);
  for (const n of [1, 30, 300]) {
    await prewarmQRCodeDataURLs(urls(n), 160);
  }
  // Every payload of the big batch now resolves from the cache — the print
  // timer in production/index.tsx only has to wait for paint, not encoding.
  const sample = [0, 150, 299].map((i) => getQRCodeDataURL(`https://erp.example/p/bulk${i}`, 160));
  const again = [0, 150, 299].map((i) => getQRCodeDataURL(`https://erp.example/p/bulk${i}`, 160));
  sample.forEach((p, i) => assert.equal(p, again[i], "cached promise reused — zero re-encode on the repeat"));
  for (const p of sample) assert.ok((await p).startsWith("data:image/png;base64,"));
});

test("prewarm: one unencodable payload does not stop the rest (sticker still prints)", async () => {
  const huge = "x".repeat(5000); // over QR capacity — qrcode rejects it
  await assert.rejects(() => getQRCodeDataURL(huge, 160), undefined, "the oversized payload itself fails");
  // The batch swallows the failure and the good payload is still warmed.
  await prewarmQRCodeDataURLs([huge, "https://erp.example/p/okA"], 160);
  assert.ok((await getQRCodeDataURL("https://erp.example/p/okA", 160)).startsWith("data:image/png;base64,"));
  // The failure is not cached as a poisoned entry — a retry re-attempts.
  await assert.rejects(() => getQRCodeDataURL(huge, 160));
});

test("structural: batched fetch + prewarmed print path, no serial per-sticker QR loop", () => {
  const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8");
  const page = read("src/pages/production/index.tsx");
  const qrUtils = read("src/lib/qr-utils.ts");
  const route = read("src/api/routes/fg-units.ts");

  // 1. The FG sticker loader collapses the per-order fan-out into one call.
  assert.ok(page.includes('"/api/fg-units/generate-batch"'), "sticker loader uses the batch endpoint");
  assert.ok(/app\.post\("\/generate-batch"/.test(route), "batch route registered");
  assert.ok(/generate-batch"[\s\S]{0,200}requirePermission\(c, "fg-units", "create"\)/.test(route), "batch route keeps the per-PO route's gate");

  // 2. The QR cache + batch prewarm exist, and the print trigger waits on the
  //    prewarm instead of a blind fixed delay.
  assert.ok(qrUtils.includes("qrDataUrlCache"), "qr-utils memoises data URLs");
  assert.ok(qrUtils.includes("export async function prewarmQRCodeDataURLs"), "batch prewarm helper exists");
  assert.ok(page.includes("prewarmQRCodeDataURLs"), "print path pre-generates the QR batch");
  assert.ok(!/\? 1500 : null/.test(page), "the blind 1500ms print delay is gone");

  // 3. No per-sticker `await getQRCodeDataURL` inside a serial loop — every
  //    use sits in a Promise.all batch (the prewarm covers the FG path).
  const src = page;
  let idx = src.indexOf("await getQRCodeDataURL");
  assert.ok(idx > -1, "the batch print paths still generate QRs locally");
  while (idx !== -1) {
    const before = src.slice(Math.max(0, idx - 600), idx);
    assert.ok(
      /Promise\.all|\.map\(async/.test(before),
      `every await getQRCodeDataURL is inside a Promise.all batch (offset ${idx})`,
    );
    idx = src.indexOf("await getQRCodeDataURL", idx + 1);
  }
});

test("whoever prints a pile is told which orders are not in it", async () => {
  const { missedStickersText } = await import("../src/lib/fg-stickers.ts");
  assert.equal(missedStickersText(["SO-1-01"]), "No stickers for SO-1-01: they could not be made. Print this order again.");
  assert.equal(
    missedStickersText(["A", "B", "C", "D", "E", "F", "G"]),
    "No stickers for A, B, C, D, E and 2 more: they could not be made. Print these orders again.",
  );
  const page = readFileSync(resolve(process.cwd(), "src/pages/production/index.tsx"), "utf8").replace(/\r\n/g, "\n");
  const loader = page.slice(page.indexOf("const fetchFgStickersForOrders = useCallback"), page.indexOf("const loadPackingHeadersForFibre"));
  // Refused by the planner, not found, refused one by one, and nothing loaded at all.
  assert.equal(loader.match(/missed\.add\(/g)?.length, 4);
  assert.match(loader, /if \(missed\.size > 0\) \{\n\s+toast\.warning\(missedStickersText\(/);
});
