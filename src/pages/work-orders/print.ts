// The paper a department gets: the order's barcode on top, one per line.
import { barcodeDataUrl } from "@/lib/barcode-image";
import { deptLabel, dmy, type OrderDetail } from "./shared";

const esc = (s: unknown): string => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Call openPaper straight from the click, or the browser blocks the window. */
export const openPaper = (): Window | null => window.open("", "_blank", "width=1100,height=800");

/** One page set per order. */
export function printOrders(w: Window, orders: OrderDetail[]): void {
  const page = (o: OrderDetail) => { const lines = o.lines.map((l) => {
    const due = l.cards.map((c) => c.due).filter(Boolean).sort()[0];
    const pos = [...new Set(l.cards.filter((c) => !c.isStock).map((c) => c.poNo))];
    return `<tr><td class="n">${l.lineNo}</td><td class="bc"><img src="${barcodeDataUrl(l.barcode)}" alt="${esc(l.barcode)}"></td><td><b>${esc(l.wipCode)}</b><br><small>${esc([l.partName, l.sizeLabel, l.fabricCode].filter(Boolean).join(" · "))}</small>${l.special ? `<br><b class="sp">${esc(l.special)}</b>` : ""}</td><td class="q">${l.qty}</td><td class="n">${l.forOrdersQty}</td><td class="n">${l.stockQty}</td><td>${dmy(due)}</td><td><small>${esc(pos.join(", "))}</small></td></tr>`;
  }).join("");
    return `<section><div class="h"><div><h1>${esc(o.orderNo)} · ${esc(deptLabel(o.dept))}</h1><p>${o.qty} pieces${o.dueDate ? ` · <b>production date ${dmy(o.dueDate)}</b>` : ""}${o.firstDue ? ` · earliest expected ${dmy(o.firstDue)}` : ""}</p><p>Created ${dmy(o.createdAt)} by ${esc(o.createdByName)}</p></div><img src="${barcodeDataUrl(o.barcode)}" alt="${esc(o.barcode)}"></div>
<table><thead><tr><th>#</th><th>Scan when finished</th><th>WIP</th><th>Make</th><th>For orders</th><th>For stock</th><th>Due</th><th>Orders</th></tr></thead><tbody>${lines}</tbody></table></section>`;
  };
  w.document.open();
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(orders.map((o) => o.orderNo).join(", "))}</title><style>
@page{size:A4 landscape;margin:8mm}*{box-sizing:border-box}section+section{page-break-before:always;margin-top:24px}body{font-family:"Segoe UI",Arial,sans-serif;font-size:11px;margin:0;color:#000}
.h{display:flex;justify-content:space-between;align-items:center;border-bottom:1.5px solid #000;padding-bottom:6px;margin-bottom:8px}
.h h1{font-size:20px;margin:0}.h p{margin:2px 0}.h img{width:260px;height:56px;display:block}
table{width:100%;border-collapse:collapse}th,td{border:.5px solid #333;padding:5px 7px;text-align:left;vertical-align:middle}th{font-size:9px;text-transform:uppercase}
.sp{border:1px solid #000;padding:0 3px;display:inline-block;margin-top:2px}.n,.q{text-align:right}.q{font-size:16px;font-weight:700}.bc{width:150px}.bc img{width:140px;height:34px;display:block}tr{page-break-inside:avoid}thead{display:table-header-group}
</style></head><body>${orders.map(page).join("")}</body></html>`);
  w.document.close();
  w.focus();
  w.setTimeout(() => w.print(), 300);
}
