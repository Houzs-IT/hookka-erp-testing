// Printing a schedule with "Mark all" puts the printed cards on a production
// order, and its number goes on the paper. A reprint shows the same number.
// The print window opens on the click and waits for the number, because a
// window opened after a server call is blocked by the browser.
import { barcodeDataUrl } from "@/lib/barcode-image";
import { PRODUCTION_ORDERS_ON } from "@/lib/production-orders-switch";
import { createOrder, whyNot } from "@/pages/work-orders/shared";
import type { WorkOrderNumbers } from "@/lib/work-order-types";

export const ORDER_NO_SLOT = '<div id="order-no" style="text-align:right;font-weight:700"></div>';
/** Prints when the number is in, or after 20 seconds without it. */
export const PRINT_WHEN_READY = "(function go(n){ if (window.__ready || n > 80) window.print(); else setTimeout(function(){ go(n + 1); }, 250); })(0);";

/** The production order of each card that is on one; read in parts, so a whole
 *  department's sheet can be asked for. */
export async function loadNumbers(cardIds: string[]): Promise<WorkOrderNumbers> {
  if (!PRODUCTION_ORDERS_ON) return {};
  const parts: string[][] = [];
  for (let i = 0; i < cardIds.length; i += 1000) parts.push(cardIds.slice(i, i + 1000));
  const found = await Promise.all(parts.map(async (jobCardIds) => {
    const res = await fetch("/api/work-orders/numbers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jobCardIds }) });
    return ((await res.json()) as { data?: WorkOrderNumbers }).data ?? {};
  }));
  return Object.assign({}, ...found) as WorkOrderNumbers;
}
/** alsoSent: orders that were waiting unsent and went out with this print. */
export type LinkResult = { ok: true; orderNo: string | null; alsoSent: string[] } | { ok: false; error: string };

export async function linkPrintToOrder(w: Window | null, input: { dept: string; cardIds: string[]; sendIds: string[]; requestId: string }): Promise<LinkResult> {
  let result: LinkResult = { ok: true, orderNo: null, alsoSent: [] };
  let orders: { orderNo: string; barcode: string }[] = [];
  if (PRODUCTION_ORDERS_ON && input.sendIds.length) {
    const j = await createOrder({ requestId: input.requestId, dept: input.dept, source: "SCHEDULE", markSent: true, lines: [{ jobCardIds: input.sendIds }] });
    result = j.success ? { ok: true, orderNo: j.data?.orderNo ?? null, alsoSent: j.data?.alsoSent ?? [] } : { ok: false, error: whyNot(j) };
  }
  if (!w) return result;
  try {
    const numbers = await loadNumbers(input.cardIds);
    orders = [...new Map(Object.values(numbers).map((o) => [o.orderNo, o])).values()].sort((a, b) => a.orderNo.localeCompare(b.orderNo));
  } catch { /* the schedule still prints, without a number */ }
  if (w.closed) return result;
  const slot = w.document.getElementById("order-no");
  if (slot) {
    if (!result.ok) slot.textContent = `NOT SENT: no production order was created. ${result.error}`;
    else {
      slot.textContent = orders.length ? `Production order: ${orders.map((o) => o.orderNo).join(", ")}` : "";
      // Every order gets its barcode; with several, its number stands above it.
      const images = orders.map((o) => {
        const box = w.document.createElement("span");
        box.style.cssText = "display:inline-block;margin:4px 0 0 24px;text-align:right";
        if (orders.length > 1) box.textContent = o.orderNo;
        const img = w.document.createElement("img");
        img.src = barcodeDataUrl(o.barcode);
        img.style.cssText = "display:block;width:220px;height:40px";
        box.appendChild(img);
        slot.appendChild(box);
        return img;
      });
      await Promise.all(images.map((img) => img.decode().catch(() => undefined)));
    }
  }
  (w as Window & { __ready?: boolean }).__ready = true;
  return result;
}
