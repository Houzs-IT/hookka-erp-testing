// ---------------------------------------------------------------------------
// mcp-stickers.ts — get_sticker_pdf: the stickers of one production order, one
// job card, or every production order of one sales order, as a PDF, read AS
// THE PERSON (owner 2026-12-12: the connector must export every document,
// within the person's own permissions). Every read is a GET through the
// person's own `read` callback; nothing here ever writes.
//   - job-card stickers: rows from the same pure pass the Production page runs
//     (baserows-core.buildBaseRows), stickers from lib/jobcard-stickers.ts.
//   - FG (packing) stickers: the FG units that already exist (GET
//     /api/fg-units), aggregated by lib/fg-stickers.ts exactly as the page does.
//     The page creates the units when it prints; the connector never does, so
//     an order with no units yet is refused (owner 2026-12-13).
//   - Fibre stickers: the Fibre job-card stickers with their packing header and
//     x/N position (fibre-sticker-set.ts), as the page's Fibre print.
// ---------------------------------------------------------------------------
import { buildBaseRows, buildOnePickerEntry, type PickerByDept } from "../../pages/production/baserows-core";
import type { JobCard, ProductionOrder } from "../../pages/production/types";
import { oemMarkForSticker, stickersForDeptRows, type DeptSticker } from "../../lib/jobcard-stickers";
import {
  aggregateFgStickers,
  customerSoOf,
  fgStickerFromUnit,
  legHeightOptionsOf,
  packingTokenItems,
  withPackingTokens,
  type FgProductMini,
  type FgSticker,
  type FgUnitMini,
} from "../../lib/fg-stickers";
import { fibreStickerParts, isOrderInFibreStickerScope, type FibreStickerPart } from "../../pages/production/fibre-sticker-set";

/** Depts whose stickers are not job-card stickers: Upholstery / Packing print FG stickers, Fibre its own set. */
export const NOT_JOB_CARD_STICKER_DEPTS: ReadonlySet<string> = new Set(["UPHOLSTERY", "PACKING", "FIBRE"]);

/** `department` values that ask for the FG (packing) stickers. */
export const FG_STICKER_DEPTS: ReadonlySet<string> = new Set(["UPHOLSTERY", "PACKING", "FG"]);

export const STICKER_MAX = 500;

/** At most this many production orders of one sales order are printed in one call. */
export const SO_ORDER_MAX = 40;

export type StickerRead = (path: string, query?: Record<string, string>) => Promise<{ ok: true; value: unknown } | { ok: false; status: number; message: string }>;

type Fail = { ok: false; status: number; message: string };

/** What a code resolved to: the orders to print, the one job card asked for (if any), and the name for the file. */
export type StickerScope = { ok: true; orders: ProductionOrder[]; card: JobCard | null; label: string; bySalesOrder: boolean };

type Plan =
  | { ok: true; order: ProductionOrder; label: string; stickers: DeptSticker[]; skipped: string[] }
  | Fail;

const data = (v: unknown): unknown => (v && typeof v === "object" && "data" in v ? (v as { data: unknown }).data : v);

/** Every line of one sales / consignment order (the Foam tab's ticked-row scope), cancelled lines left out. */
export function ordersOfSalesOrder<T extends { poNo: string; status?: string; companySOId?: string; companyCOId?: string }>(orders: readonly T[], soNo: string): T[] {
  const want = soNo.trim().toUpperCase();
  return orders.filter(
    (o) =>
      (o.status || "").toUpperCase() !== "CANCELLED" &&
      ((o.companySOId || "").toUpperCase() === want || (o.companyCOId || "").toUpperCase() === want),
  );
}

/**
 * `code` = a production order number / id or a job card id (scan-lookup, then
 * the order with fresh=1), else a sales / consignment order number (the
 * production-order list scoped to it, as the person).
 */
export async function resolveStickerScope(read: StickerRead, code: string): Promise<StickerScope | Fail> {
  const found = await read("/api/production-orders/scan-lookup", { code });
  if (!found.ok) return found;
  const hit = (data(found.value) as Array<{ id?: string }> | null)?.[0];
  if (hit?.id) {
    const got = await read(`/api/production-orders/${encodeURIComponent(hit.id)}`, { fresh: "1" });
    if (!got.ok) return got;
    const order = data(got.value) as ProductionOrder | null;
    if (!order?.id || !Array.isArray(order.jobCards)) return { ok: false, status: 404, message: "Production order not found." };
    return { ok: true, orders: [order], card: order.jobCards.find((jc) => jc.id === code) ?? null, label: order.poNo, bySalesOrder: false };
  }
  const list = await read("/api/production-orders", { fields: "minimal", include: "jobCards", scope: code });
  const orders = list.ok ? ordersOfSalesOrder((data(list.value) as ProductionOrder[] | null) ?? [], code) : [];
  if (list.ok === false && list.status !== 404) return list;
  if (orders.length === 0) return { ok: false, status: 404, message: `No production order, job card or sales order "${code}" found.` };
  if (orders.length > SO_ORDER_MAX) return { ok: false, status: 400, message: `${code} has ${orders.length} production orders, more than ${SO_ORDER_MAX}; ask for one production order at a time.` };
  orders.sort((a, b) => a.poNo.localeCompare(b.poNo));
  return { ok: true, orders, card: null, label: code.toUpperCase(), bySalesOrder: true };
}

/** Job-card stickers of a resolved scope. `dept` narrows to one department; without it every job-card department prints. */
export function jobCardStickersFor(scope: StickerScope, dept: string | null, origin: string, today: string): Plan {
  const { orders, card } = scope;
  const want = card ? card.departmentCode : dept ? dept.toUpperCase() : null;
  const allDepts = [...new Set(orders.flatMap((o) => o.jobCards.map((jc) => jc.departmentCode)))];
  const depts = want ? [want] : allDepts;
  const skipped = depts.filter((d) => NOT_JOB_CARD_STICKER_DEPTS.has(d));
  const printable = depts.filter((d) => !NOT_JOB_CARD_STICKER_DEPTS.has(d));
  if (want && !allDepts.includes(want)) return { ok: false, status: 404, message: `${scope.label} has no ${want} job card.` };

  const picker = new Map<string, PickerByDept>(orders.map((o) => [o.id, buildOnePickerEntry(o)]));
  const poNoById = new Map(orders.map((o) => [o.id, o.poNo]));
  const stickers: DeptSticker[] = [];
  for (const d of printable) {
    const rows = buildBaseRows(orders, picker, "full", d, today).filter((r) => r._deptCode === d && (!card || r.jobCardId === card.id));
    stickers.push(...stickersForDeptRows(rows, poNoById, d, { baseUrl: origin }));
  }
  return { ok: true, order: orders[0], label: scope.label, stickers, skipped };
}

/**
 * The job-card stickers to print. `code` = a production order number / id, a
 * job card id (then only that card's stickers), or a sales order number (every
 * production order of it). `dept` narrows to one department.
 */
export async function planStickers(read: StickerRead, code: string, dept: string | null, origin: string, today: string): Promise<Plan> {
  const scope = await resolveStickerScope(read, code);
  if (!scope.ok) return scope;
  return jobCardStickersFor(scope, dept, origin, today);
}

/** The variants-config parts the stickers read: WIP type names (component badge) and the leg-height catalogs (legs packed separately). */
export type StickerVariants = { wipTypes?: unknown; sofaLegHeights?: unknown; legHeights?: unknown } | null | undefined;

/**
 * The FG stickers of `orders` from the FG units that ALREADY exist, aggregated
 * exactly as the page's fetchFgStickersForOrders. `requireAll` = refuse when an
 * order has no units yet (the FG print); without it those orders are left out
 * (the Fibre headers, where the page falls back to the Fibre card's details).
 */
export async function readFgStickers(
  read: StickerRead,
  orders: readonly ProductionOrder[],
  variants: StickerVariants,
  requireAll: boolean,
): Promise<{ ok: true; stickers: FgSticker[]; withoutUnits: string[] } | Fail> {
  const customerSOBySo = new Map<string, string>();
  for (const id of new Set(orders.map((o) => o.salesOrderId).filter(Boolean))) {
    const r = await read(`/api/sales-orders/${encodeURIComponent(id)}`);
    const so = r.ok ? (data(r.value) as { customerSO?: string | null; customerSOId?: string | null } | null) : null;
    if (so) customerSOBySo.set(id, customerSoOf(so));
  }
  const all: FgSticker[] = [];
  const withUnits: ProductionOrder[] = [];
  const withoutUnits: string[] = [];
  for (const o of orders) {
    const r = await read("/api/fg-units", { poId: o.id });
    if (!r.ok) return r;
    const units = (data(r.value) as FgUnitMini[] | null) ?? [];
    if (units.length === 0) {
      withoutUnits.push(o.poNo);
      continue;
    }
    withUnits.push(o);
    const pr = o.productId ? await read(`/api/products/${encodeURIComponent(o.productId)}`) : null;
    const p = pr?.ok ? ((data(pr.value) as FgProductMini | null) ?? undefined) : undefined;
    for (const u of units) all.push(fgStickerFromUnit(u, o, p, customerSOBySo.get(o.salesOrderId) ?? ""));
  }
  if (requireAll && withoutUnits.length > 0) {
    return {
      ok: false,
      status: 409,
      message: `FG stickers for ${withoutUnits.join(", ")} have not been printed from the Production page yet, so no FG units exist; print them there first.`,
    };
  }
  const stickers = aggregateFgStickers(all, requireAll ? orders : withUnits, legHeightOptionsOf(variants?.sofaLegHeights), legHeightOptionsOf(variants?.legHeights));
  return { ok: true, stickers, withoutUnits };
}

/** The packing-rack tokens a print already minted (read-only GET); any not found keep the /worker/scan fallback, as on the page. */
export async function readPackingTokens(read: StickerRead, stickers: FgSticker[]): Promise<FgSticker[]> {
  const seen = new Set<string>();
  const items = packingTokenItems(stickers).filter((it) => {
    const k = `${it.poNo}|${it.pieceName}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (items.length === 0) return stickers;
  const r = await read("/api/production-orders/packing-rack-tokens", { items: JSON.stringify(items) });
  if (!r.ok) return stickers;
  const list = (data(r.value) as { items?: Array<{ poNo?: string; pieceName?: string; token?: string | null; cardId?: string | null }> } | null)?.items ?? [];
  const tokens: Record<string, string> = {};
  const cardIds: Record<string, string> = {};
  for (const it of list) {
    const k = `${it.poNo ?? ""}|${it.pieceName ?? ""}`;
    if (it.token) tokens[k] = it.token;
    if (it.cardId) cardIds[k] = it.cardId;
  }
  return withPackingTokens(stickers, tokens, cardIds);
}

/** The FG stickers of a resolved scope, ready to draw. */
export async function planFgStickers(read: StickerRead, scope: StickerScope, variants: StickerVariants): Promise<{ ok: true; stickers: FgSticker[] } | Fail> {
  const got = await readFgStickers(read, scope.orders, variants, true);
  if (!got.ok) return got;
  if (got.stickers.length === 0) return { ok: false, status: 404, message: `${scope.label} has no FG stickers to print.` };
  return { ok: true, stickers: await readPackingTokens(read, got.stickers) };
}

/** One Fibre sticker, ready to draw. */
export type FibreSticker = DeptSticker & FibreStickerPart;

/**
 * The Fibre stickers of a resolved scope, as the page's Print on the Fibre tab:
 * the Fibre job-card stickers, each headed by its PO's packing sticker (read
 * from the FG units that exist; else the Fibre card's own details, as the page
 * falls back) and numbered x/N within its sales order.
 */
export async function planFibreStickers(
  read: StickerRead,
  scope: StickerScope,
  variants: StickerVariants,
  origin: string,
  today: string,
): Promise<{ ok: true; stickers: FibreSticker[]; withoutPackingData: string[] } | Fail> {
  const { orders, card } = scope;
  if (!orders.some((o) => o.jobCards.some((jc) => jc.departmentCode === "FIBRE"))) return { ok: false, status: 404, message: `${scope.label} has no FIBRE job card.` };
  const picker = new Map<string, PickerByDept>(orders.map((o) => [o.id, buildOnePickerEntry(o)]));
  const poNoById = new Map(orders.map((o) => [o.id, o.poNo]));
  const rows = buildBaseRows(orders, picker, "full", "FIBRE", today).filter((r) => r._deptCode === "FIBRE" && (!card || r.jobCardId === card.id));
  const jc = stickersForDeptRows(rows, poNoById, "FIBRE", { baseUrl: origin });
  if (jc.length === 0) return { ok: false, status: 404, message: `${scope.label} has no Fibre stickers to print.` };

  const fibrePoNos = new Set(jc.map((s) => s.poNo));
  const fibreSoNos = new Set(jc.map((s) => s.salesOrderNo || "").filter(Boolean));
  const list = await read("/api/production-orders", { fields: "minimal", include: "jobCards", scope: [...fibrePoNos, ...fibreSoNos].join(",") });
  if (!list.ok) return list;
  const inScope = ((data(list.value) as ProductionOrder[] | null) ?? []).filter((o) => isOrderInFibreStickerScope(o, fibrePoNos, fibreSoNos));
  const headers = await readFgStickers(read, inScope, variants, false);
  if (!headers.ok) return headers;
  const parts = fibreStickerParts(jc, headers.stickers);
  const stickers = jc.map((s, i) => ({ ...s, ...parts[i] }));
  return { ok: true, stickers, withoutPackingData: [...new Set(stickers.filter((s) => !s.fromPacking).map((s) => s.poNo))] };
}

/** customers.oem_marking by customer name, for the stickers' customers only. */
export async function readOemMarks(read: StickerRead, stickers: readonly { customerName?: string }[]): Promise<Map<string, { bedframe: string; sofa: string; accessory: string }>> {
  const marks = new Map<string, { bedframe: string; sofa: string; accessory: string }>();
  for (const name of new Set(stickers.map((s) => s.customerName ?? "").filter(Boolean))) {
    const r = await read("/api/customers", { search: name });
    if (!r.ok) continue;
    const list = (data(r.value) as Array<{ name?: string; oemMarking?: { bedframe?: string; sofa?: string; accessory?: string } }> | null) ?? [];
    const c = list.find((x) => x.name === name);
    if (c) marks.set(name, { bedframe: c.oemMarking?.bedframe ?? "NONE", sofa: c.oemMarking?.sofa ?? "NONE", accessory: c.oemMarking?.accessory ?? "NONE" });
  }
  return marks;
}

export const oemMark = oemMarkForSticker;
