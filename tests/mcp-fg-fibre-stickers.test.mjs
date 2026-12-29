import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import {
  planFgStickers,
  planFibreStickers,
  planStickers,
  resolveStickerScope,
  readPackingTokens,
} from "../src/api/lib/mcp-stickers.ts";
import { buildFgStickerPdf, buildFibreStickerPdf, fgStickerPages, FG_QR_MM, FIBRE_QR_MM } from "../src/api/lib/fg-sticker-pdf.ts";
import { aggregateFgStickers, fgStickerFromUnit, packingStickerUrl, packingTokenItems, withPackingTokens } from "../src/lib/fg-stickers.ts";
import { fibreStickerParts } from "../src/pages/production/fibre-sticker-set.ts";
import { stickersForDeptRows } from "../src/lib/jobcard-stickers.ts";
import { buildBaseRows, buildOnePickerEntry } from "../src/pages/production/baserows-core.ts";
import { resolvePackingRackTokens } from "../src/api/lib/packing-rack-tokens.ts";

const ORIGIN = "https://erp.example";
const TODAY = "2026-12-13";
const isPdf = (bytes) => new TextDecoder().decode(bytes.slice(0, 5)) === "%PDF-";
const mmSize = (p) => {
  const { width, height } = p.getSize();
  return `${Math.round(width / 2.8346)}x${Math.round(height / 2.8346)}`;
};

const jc = (id, departmentCode, over = {}) => ({ id, departmentCode, status: "WAITING", wipQty: 1, dueDate: "2026-12-20", ...over });

function order(id, poNo, over = {}) {
  return {
    id, poNo, status: "PENDING", productId: `prod-${id}`, productCode: "5530-1A(LHF)", productName: "5530 Sofa",
    itemCategory: "SOFA", quantity: 1, sizeLabel: "28", sizeCode: "", fabricCode: "PC151-01",
    salesOrderId: "so-11", salesOrderNo: "SO-2611-011", companySOId: "SO-2611-011", consignmentOrderId: "",
    customerName: "Houzs Century", customerPOId: "CPO-9", customerReference: "REF-1", customerState: "SEL",
    legHeightInches: 6, divanHeightInches: null, gapInches: null, specialOrder: "",
    jobCards: [jc(`${id}-fib`, "FIBRE"), jc(`${id}-pack`, "PACKING")],
    ...over,
  };
}

const sofaA = order("po1", "SO-2611-011-01");
const sofaB = order("po2", "SO-2611-011-02", { productCode: "5530-1A(RHF)" });
const pillow = order("po3", "SO-2611-011-03", {
  productCode: "PILLOW-SQ", productName: "SQUARE PILLOW (16\"X16\")", itemCategory: "ACCESSORY", legHeightInches: null,
  jobCards: [jc("po3-pack", "PACKING")],
});
const cancelled = order("po4", "SO-2611-011-04", { status: "CANCELLED" });
const otherSo = order("po9", "SO-2611-012-01", { companySOId: "SO-2611-012", salesOrderId: "so-12" });

const unit = (o, n, over = {}) => ({
  id: `fg-${o.id}-${n}`, unitSerial: `${o.poNo}-U${n}`, shortCode: `B${n}`, poId: o.id, poNo: o.poNo,
  productCode: o.productCode, productName: o.productName, unitNo: 1, totalUnits: 1, pieceNo: n, totalPieces: 1,
  pieceName: "", customerName: o.customerName, customerHub: "Houzs KL", mfdDate: null, ...over,
});

const VARIANTS = { wipTypes: [], sofaLegHeights: [{ value: '6"', priceSen: 0, packSeparately: true }], legHeights: [] };

const GET_PATHS = [
  /^\/api\/production-orders\/scan-lookup$/,
  /^\/api\/production-orders\/[^/]+$/,
  /^\/api\/production-orders$/,
  /^\/api\/production-orders\/packing-rack-tokens$/,
  /^\/api\/fg-units$/,
  /^\/api\/products\/[^/]+$/,
  /^\/api\/sales-orders\/[^/]+$/,
  /^\/api\/customers$/,
];

/** A `read` that answers like the ERP's GET endpoints and records every path it was asked for. */
function fakeErp({ orders = [sofaA, sofaB, pillow, cancelled, otherSo], units = {}, tokens = {}, products = {}, salesOrders = {} } = {}) {
  const asked = [];
  const read = async (path, query) => {
    asked.push({ path, query });
    if (path === "/api/production-orders/scan-lookup") {
      const hit = orders.find((o) => o.poNo.toLowerCase() === String(query.code).toLowerCase() || o.id === query.code || o.jobCards.some((j) => j.id === query.code));
      return { ok: true, value: { success: true, data: hit ? [{ id: hit.id }] : [] } };
    }
    if (path === "/api/production-orders") {
      const scope = String(query.scope).split(",");
      return { ok: true, value: { success: true, data: orders.filter((o) => scope.some((t) => [o.id, o.poNo, o.companySOId, o.companyCOId, o.salesOrderId].includes(t))) } };
    }
    if (path === "/api/production-orders/packing-rack-tokens") {
      const items = JSON.parse(query.items).map((it) => ({ ...it, token: tokens[`${it.poNo}|${it.pieceName}`] ?? null, cardId: `card-${it.poNo}` }));
      return { ok: true, value: { success: true, data: { items } } };
    }
    if (path.startsWith("/api/production-orders/")) {
      const o = orders.find((x) => x.id === decodeURIComponent(path.split("/").pop()));
      return o ? { ok: true, value: { success: true, data: o } } : { ok: false, status: 404, message: "nope" };
    }
    if (path === "/api/fg-units") return { ok: true, value: { success: true, data: units[query.poId] ?? [] } };
    if (path.startsWith("/api/products/")) {
      const p = products[decodeURIComponent(path.split("/").pop())];
      return p ? { ok: true, value: { success: true, data: p } } : { ok: false, status: 404, message: "nope" };
    }
    if (path.startsWith("/api/sales-orders/")) {
      const so = salesOrders[decodeURIComponent(path.split("/").pop())];
      return so ? { ok: true, value: { success: true, data: so } } : { ok: false, status: 404, message: "nope" };
    }
    if (path === "/api/customers") return { ok: true, value: { success: true, data: [] } };
    return { ok: false, status: 404, message: "nope" };
  };
  return { read, asked };
}

const onlyGets = (asked) => {
  for (const a of asked) {
    assert.ok(GET_PATHS.some((re) => re.test(a.path)), `unexpected path ${a.path}`);
    assert.ok(!/generate|backfill|scan$/.test(a.path), `never a write endpoint: ${a.path}`);
  }
};

test("a sales order number resolves to its production orders, cancelled and other orders left out", async () => {
  const { read, asked } = fakeErp();
  const scope = await resolveStickerScope(read, "SO-2611-011");
  assert.equal(scope.ok, true);
  assert.deepEqual(scope.orders.map((o) => o.poNo), ["SO-2611-011-01", "SO-2611-011-02", "SO-2611-011-03"]);
  assert.equal(scope.label, "SO-2611-011");
  assert.equal(scope.bySalesOrder, true);
  assert.deepEqual(asked.map((a) => a.path), ["/api/production-orders/scan-lookup", "/api/production-orders"]);
  assert.deepEqual(asked[1].query, { fields: "minimal", include: "jobCards", scope: "SO-2611-011" });
  onlyGets(asked);
});

test("a production order number still resolves to that one order (fresh=1), and an unknown code is 404", async () => {
  const { read, asked } = fakeErp();
  const scope = await resolveStickerScope(read, "SO-2611-011-02");
  assert.deepEqual([scope.ok, scope.orders.length, scope.label, scope.bySalesOrder], [true, 1, "SO-2611-011-02", false]);
  assert.deepEqual(asked[1], { path: "/api/production-orders/po2", query: { fresh: "1" } });
  const none = await resolveStickerScope(fakeErp().read, "SO-9999-999");
  assert.deepEqual([none.ok, none.status], [false, 404]);
});

test("job-card stickers of a sales order: every order's cards, FG / fibre depts skipped", async () => {
  const { read } = fakeErp({ orders: [order("po1", "SO-2611-011-01", { jobCards: [jc("w1", "WOOD_CUT"), jc("p1", "PACKING")] }), order("po2", "SO-2611-011-02", { jobCards: [jc("w2", "WOOD_CUT")] })] });
  const plan = await planStickers(read, "SO-2611-011", null, ORIGIN, TODAY);
  assert.equal(plan.ok, true);
  assert.deepEqual([...new Set(plan.stickers.map((s) => s.poNo))].sort(), ["SO-2611-011-01", "SO-2611-011-02"]);
  assert.deepEqual(plan.skipped, ["PACKING"]);
});

/** What the page's fetchFgStickersForOrders builds from the same units (the units its generate call returns). */
function pageFgStickers(orders, units, products, customerSO) {
  const all = [];
  for (const o of orders) for (const u of units[o.id] ?? []) all.push(fgStickerFromUnit(u, o, products[o.productId], customerSO));
  return aggregateFgStickers(all, orders, VARIANTS.sofaLegHeights, VARIANTS.legHeights);
}

/** The page's enrichWithPackingTokens, given the server's answer for the pieces it asks about. */
function pageWithTokens(stickers, tokens) {
  const cardIds = {};
  for (const it of packingTokenItems(stickers)) cardIds[`${it.poNo}|${it.pieceName}`] = `card-${it.poNo}`;
  return withPackingTokens(stickers, tokens, cardIds);
}

test("FG stickers: the same fields, numbering and QR the page builds from the same FG units", async () => {
  const units = { po1: [unit(sofaA, 1)], po2: [unit(sofaB, 1)], po3: [unit(pillow, 1), unit(pillow, 2, { unitNo: 2 })] };
  const products = { "prod-po1": { id: "prod-po1", code: "5530-1A(LHF)", sizeCode: "1A(LHF)" } };
  const tokens = { "SO-2611-011-01|sofa": "a".repeat(64) };
  const { read, asked } = fakeErp({ units, products, tokens, salesOrders: { "so-11": { customerSOId: "CUST-SO-7" } } });
  const scope = await resolveStickerScope(read, "SO-2611-011");
  const plan = await planFgStickers(read, scope, VARIANTS);
  assert.equal(plan.ok, true);
  const expected = pageWithTokens(pageFgStickers(scope.orders, units, products, "CUST-SO-7"), tokens);
  assert.deepEqual(plan.stickers, expected);

  const [c1, c2, legs, carton] = plan.stickers;
  assert.deepEqual([c1.pieceNo, c1.totalPieces, c2.pieceNo, legs.pieceNo, carton.pieceNo, carton.totalPieces], [1, 4, 2, 3, 4, 4]);
  assert.equal(c1.boxLabel, "5530-1A(LHF)+1A(RHF)");
  assert.equal(c1.sizeLabel, "1A(LHF)");
  assert.equal(c1.seatSize, "28");
  assert.equal(c1.customerSO, "CUST-SO-7");
  assert.equal(legs.isSyntheticLegs, true);
  assert.equal(carton.isPillowCarton, true);
  assert.deepEqual(carton.pillowLines, [{ name: "SQUARE PILLOW (16\"X16\")", fabric: "PC151-01", qty: 2 }]);

  const pages = fgStickerPages(plan.stickers, (s) => packingStickerUrl(ORIGIN, s), () => "");
  assert.equal(pages.length, 3, "the Legs sticker prints inside Compartment 1's card");
  assert.equal(pages[0].legsPair?.key, legs.key);
  assert.equal(pages[0].qrPayload, `${ORIGIN}/p/${"a".repeat(64)}?p=1`);
  assert.equal(pages[1].qrPayload, `${ORIGIN}/worker/scan?op=FG-PACKING&po=SO-2611-011-02&p=2&t=4&pn=sofa&jc=card-SO-2611-011-02`);
  onlyGets(asked);
});

test("FG stickers: an order with no FG units yet is refused and nothing is ever written", async () => {
  const { read, asked } = fakeErp({ units: { po1: [unit(sofaA, 1)] } });
  const scope = await resolveStickerScope(read, "SO-2611-011");
  const plan = await planFgStickers(read, scope, VARIANTS);
  assert.deepEqual([plan.ok, plan.status], [false, 409]);
  assert.match(plan.message, /SO-2611-011-02, SO-2611-011-03 have not been printed from the Production page yet, so no FG units exist; print them there first/);
  assert.ok(asked.some((a) => a.path === "/api/fg-units"), "units read with a GET");
  assert.ok(!asked.some((a) => a.path.includes("packing-rack-tokens")), "no token lookup for a refused print");
  onlyGets(asked);
});

test("packing tokens: only tokens that exist are used; a missing one keeps the page's /worker/scan fallback", async () => {
  const s = { key: "k", poNo: "SO-1-01", pieceName: "HB", pieceNo: 1, totalPieces: 2 };
  const { read, asked } = fakeErp({ tokens: {} });
  const [out] = await readPackingTokens(read, [s]);
  assert.equal(out.packingToken, undefined);
  assert.equal(packingStickerUrl(ORIGIN, out), `${ORIGIN}/worker/scan?op=FG-PACKING&po=SO-1-01&p=1&t=2&pn=HB&jc=card-SO-1-01`);
  assert.deepEqual(JSON.parse(asked[0].query.items), [{ poNo: "SO-1-01", pieceName: "HB" }]);
});

function fakeDb(cards, tokens) {
  const sql = [];
  const stmt = (q, binds = []) => ({
    bind: (...b) => stmt(q, b),
    all: async () => {
      sql.push(q);
      if (q.includes("FROM production_orders")) return { results: [{ id: "po1", poNo: "SO-1-01" }] };
      if (q.includes("departmentCode = 'PACKING'")) return { results: cards };
      if (q.includes("qr_token FROM job_cards")) return { results: binds.map((id) => ({ id, qr_token: tokens[id] ?? null })) };
      return { results: [] };
    },
    first: async () => {
      sql.push(q);
      return null;
    },
    run: async () => {
      sql.push(q);
      return {};
    },
  });
  return { sql, prepare: (q) => stmt(q) };
}

test("GET packing-rack-tokens resolver: read-only mode never mints, alters or updates", async () => {
  const cards = [{ id: "jc-hb", productionOrderId: "po1", wipLabel: "HB", status: "PENDING" }, { id: "jc-dv", productionOrderId: "po1", wipLabel: "Divan", status: "PENDING" }];
  const db = fakeDb(cards, { "jc-hb": "t".repeat(64) });
  const tokens = {};
  const cardIds = {};
  const wanted = new Map([["SO-1-01|HB", { poNo: "SO-1-01", pieceName: "HB" }], ["SO-1-01|Divan", { poNo: "SO-1-01", pieceName: "Divan" }]]);
  await resolvePackingRackTokens(db, wanted, false, tokens, cardIds);
  assert.equal(tokens["SO-1-01|HB"], "t".repeat(64));
  assert.equal(tokens["SO-1-01|Divan"], undefined, "an unminted card stays unminted");
  assert.equal(cardIds["SO-1-01|Divan"], "jc-dv");
  for (const q of db.sql) assert.match(q.trim(), /^SELECT/i, `read-only: ${q}`);
});

test("printing 200 stickers asks as often as printing one", async () => {
  const asked = async (n) => {
    const cards = Array.from({ length: n }, (_, i) => ({ id: `jc-${i}`, productionOrderId: "po1", wipLabel: `Box ${i}`, status: "PENDING" }));
    const db = fakeDb(cards, {});
    await resolvePackingRackTokens(db, new Map([["SO-1-01|Box 0", { poNo: "SO-1-01", pieceName: "Box 0" }]]), true, {}, {});
    return db.sql.length;
  };
  await asked(1); // the first call also makes sure the column is there
  assert.equal(await asked(200), await asked(1));
});

test("Fibre stickers: the page's set (packing header, x/N within the SO, Fibre QR)", async () => {
  const units = { po1: [unit(sofaA, 1)], po2: [unit(sofaB, 1)], po3: [unit(pillow, 1)] };
  const { read, asked } = fakeErp({ units });
  const scope = await resolveStickerScope(read, "SO-2611-011");
  const plan = await planFibreStickers(read, scope, VARIANTS, ORIGIN, TODAY);
  assert.equal(plan.ok, true);

  const picker = new Map(scope.orders.map((o) => [o.id, buildOnePickerEntry(o)]));
  const rows = buildBaseRows(scope.orders, picker, "full", "FIBRE", TODAY).filter((r) => r._deptCode === "FIBRE");
  const jcStickers = stickersForDeptRows(rows, new Map(scope.orders.map((o) => [o.id, o.poNo])), "FIBRE", { baseUrl: ORIGIN });
  const headers = pageFgStickers([sofaA, sofaB], units, {}, "");
  const parts = fibreStickerParts(jcStickers, headers);
  assert.deepEqual(plan.stickers, jcStickers.map((s, i) => ({ ...s, ...parts[i] })));
  assert.ok(plan.stickers.length >= 2);
  assert.ok(plan.stickers.every((s) => s.fromPacking && s.header.customerHub === "Houzs KL"));
  assert.deepEqual(plan.stickers.map((s) => `${s.setPosition.position}/${s.setPosition.setSize}`), plan.stickers.map((_, i) => `${i + 1}/${plan.stickers.length}`));
  assert.match(plan.stickers[0].qrPayload, /^https:\/\/erp\.example\/worker\/scan\?op=po1-fib&dept=FIBRE&po=SO-2611-011-01/);
  assert.deepEqual(plan.withoutPackingData, []);
  onlyGets(asked);
});

test("Fibre stickers without FG units fall back to the Fibre card's details, as the page does", async () => {
  const { read, asked } = fakeErp({ units: {} });
  const scope = await resolveStickerScope(read, "SO-2611-011-01");
  const plan = await planFibreStickers(read, scope, VARIANTS, ORIGIN, TODAY);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.withoutPackingData, ["SO-2611-011-01"]);
  assert.equal(plan.stickers[0].fromPacking, false);
  assert.equal(plan.stickers[0].header.customerName, "Houzs Century");
  onlyGets(asked);
});

test("PDFs: FG and Fibre stickers are 100x150mm, one page per card, QR sizes as the page", async () => {
  const units = { po1: [unit(sofaA, 1)], po2: [unit(sofaB, 1)], po3: [unit(pillow, 1)] };
  const { read } = fakeErp({ units });
  const scope = await resolveStickerScope(read, "SO-2611-011");
  const fg = await planFgStickers(read, scope, VARIANTS);
  const pages = fgStickerPages(fg.stickers, (s) => packingStickerUrl(ORIGIN, s), () => "TAG");
  const fgBytes = await buildFgStickerPdf(pages, null);
  assert.ok(isPdf(fgBytes));
  const fgPdf = await PDFDocument.load(fgBytes);
  assert.deepEqual(fgPdf.getPages().map(mmSize), pages.map(() => "100x150"));

  const fibre = await planFibreStickers(read, scope, VARIANTS, ORIGIN, TODAY);
  const fibreBytes = await buildFibreStickerPdf(fibre.stickers.map((s) => ({ header: s.header, qrPayload: s.qrPayload, componentLabel: "BASE", setPosition: s.setPosition })), null);
  const fibrePdf = await PDFDocument.load(fibreBytes);
  assert.deepEqual(fibrePdf.getPages().map(mmSize), fibre.stickers.map(() => "100x150"));

  assert.equal(Math.round(FG_QR_MM.alone * 100) / 100, 27.52, "<QRImg size={104}> at 96 CSS px per inch");
  assert.equal(Math.round(FG_QR_MM.withPillow * 100) / 100, 19.05, "<QRImg size={72}> beside a pillow pair");
  assert.equal(FIBRE_QR_MM, 28);
});
