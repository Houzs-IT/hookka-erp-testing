// Printing a schedule with "Mark all" puts the printed cards on a production
// order, and its number goes on the paper. A reprint shows the same number.
// The print window opens on the click and waits for the number, because a
// window opened after a server call is blocked by the browser.
import { barcodeDataUrl } from "@/lib/barcode-image";
import { createOrder } from "@/pages/work-orders/shared";

export const ORDER_NO_SLOT = '<div id="order-no" style="text-align:right;font-weight:700"></div>';
/** Prints when the number is in, or after 20 seconds without it. */
export const PRINT_WHEN_READY = "(function go(n){ if (window.__ready || n > 80) window.print(); else setTimeout(function(){ go(n + 1); }, 250); })(0);";

type Numbers = Record<string, { orderNo: string; barcode: string }>;
export type LinkResult = { ok: true; orderNo: string | null } | { ok: false; error: string };

export async function linkPrintToOrder(w: Window | null, input: { dept: string; cardIds: string[]; sendIds: string[]; requestId: string }): Promise<LinkResult> {
  let result: LinkResult = { ok: true, orderNo: null };
  let orders: { orderNo: string; barcode: string }[] = [];
  if (input.sendIds.length) {
    const j = await createOrder({ requestId: input.requestId, dept: input.dept, source: "SCHEDULE", markSent: true, lines: [{ jobCardIds: input.sendIds }] });
    result = j.success ? { ok: true, orderNo: j.data?.orderNo ?? null } : { ok: false, error: j.error ?? "The production order was not created." };
  }
  if (!w) return result;
  try {
    const res = await fetch("/api/work-orders/numbers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jobCardIds: input.cardIds }) });
    const j = (await res.json()) as { data?: Numbers };
    orders = [...new Map(Object.values(j.data ?? {}).map((o) => [o.orderNo, o])).values()].sort((a, b) => a.orderNo.localeCompare(b.orderNo));
  } catch { /* the schedule still prints, without a number */ }
  if (w.closed) return result;
  const slot = w.document.getElementById("order-no");
  if (slot) {
    if (!result.ok) slot.textContent = "NOT SENT: no production order was created";
    else {
      slot.textContent = orders.length ? `Production order: ${orders.map((o) => o.orderNo).join(", ")}` : "";
      if (orders.length === 1) {
        const img = w.document.createElement("img");
        img.src = barcodeDataUrl(orders[0].barcode);
        img.style.cssText = "display:block;margin-left:auto;width:220px;height:40px";
        slot.appendChild(img);
        await img.decode().catch(() => undefined);
      }
    }
  }
  (w as Window & { __ready?: boolean }).__ready = true;
  return result;
}
