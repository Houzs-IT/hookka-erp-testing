// ---------------------------------------------------------------------------
// mcp-stickers.ts — get_sticker_pdf: the job-card stickers of one production
// order (or one job card) as a PDF, read AS THE PERSON (owner 2026-12-12: the
// connector must export every document, within the person's own permissions).
// Rows come from the same pure pass the Production page runs
// (baserows-core.buildBaseRows), stickers from the same builder
// (lib/jobcard-stickers.ts), drawn by jobcard-sticker-pdf.ts.
// ---------------------------------------------------------------------------
import { buildBaseRows, buildOnePickerEntry, type PickerByDept } from "../../pages/production/baserows-core";
import type { ProductionOrder } from "../../pages/production/types";
import { oemMarkForSticker, stickersForDeptRows, type DeptSticker } from "../../lib/jobcard-stickers";

/** Depts whose stickers are not job-card stickers: Upholstery / Packing print FG stickers, Fibre its own set. */
export const NOT_JOB_CARD_STICKER_DEPTS: ReadonlySet<string> = new Set(["UPHOLSTERY", "PACKING", "FIBRE"]);

export const STICKER_MAX = 500;

export type StickerRead = (path: string, query?: Record<string, string>) => Promise<{ ok: true; value: unknown } | { ok: false; status: number; message: string }>;

type Plan =
  | { ok: true; order: ProductionOrder; stickers: DeptSticker[]; skipped: string[] }
  | { ok: false; status: number; message: string };

const data = (v: unknown): unknown => (v && typeof v === "object" && "data" in v ? (v as { data: unknown }).data : v);

/**
 * The stickers to print. `code` = a production order number / id, or a job
 * card id (then only that card's stickers). `dept` narrows a production order
 * to one department; without it every job-card department of the order prints.
 */
export async function planStickers(read: StickerRead, code: string, dept: string | null, origin: string, today: string): Promise<Plan> {
  const found = await read("/api/production-orders/scan-lookup", { code });
  if (!found.ok) return found;
  const hit = (data(found.value) as Array<{ id?: string }> | null)?.[0];
  if (!hit?.id) return { ok: false, status: 404, message: `No production order or job card "${code}" found.` };
  const got = await read(`/api/production-orders/${encodeURIComponent(hit.id)}`, { fresh: "1" });
  if (!got.ok) return got;
  const order = data(got.value) as ProductionOrder | null;
  if (!order?.id || !Array.isArray(order.jobCards)) return { ok: false, status: 404, message: "Production order not found." };

  const card = order.jobCards.find((jc) => jc.id === code);
  const want = card ? card.departmentCode : dept ? dept.toUpperCase() : null;
  const depts = want ? [want] : [...new Set(order.jobCards.map((jc) => jc.departmentCode))];
  const skipped = depts.filter((d) => NOT_JOB_CARD_STICKER_DEPTS.has(d));
  const printable = depts.filter((d) => !NOT_JOB_CARD_STICKER_DEPTS.has(d));
  if (want && !order.jobCards.some((jc) => jc.departmentCode === want)) return { ok: false, status: 404, message: `${order.poNo} has no ${want} job card.` };

  const picker = new Map<string, PickerByDept>([[order.id, buildOnePickerEntry(order)]]);
  const poNoById = new Map([[order.id, order.poNo]]);
  const stickers: DeptSticker[] = [];
  for (const d of printable) {
    const rows = buildBaseRows([order], picker, "full", d, today).filter((r) => r._deptCode === d && (!card || r.jobCardId === card.id));
    stickers.push(...stickersForDeptRows(rows, poNoById, d, { baseUrl: origin }));
  }
  return { ok: true, order, stickers, skipped };
}

/** customers.oem_marking by customer name, for the stickers' customers only. */
export async function readOemMarks(read: StickerRead, stickers: readonly DeptSticker[]): Promise<Map<string, { bedframe: string; sofa: string; accessory: string }>> {
  const marks = new Map<string, { bedframe: string; sofa: string; accessory: string }>();
  for (const name of new Set(stickers.map((s) => s.customerName).filter(Boolean))) {
    const r = await read("/api/customers", { search: name });
    if (!r.ok) continue;
    const list = (data(r.value) as Array<{ name?: string; oemMarking?: { bedframe?: string; sofa?: string; accessory?: string } }> | null) ?? [];
    const c = list.find((x) => x.name === name);
    if (c) marks.set(name, { bedframe: c.oemMarking?.bedframe ?? "NONE", sofa: c.oemMarking?.sofa ?? "NONE", accessory: c.oemMarking?.accessory ?? "NONE" });
  }
  return marks;
}

export const oemMark = oemMarkForSticker;
