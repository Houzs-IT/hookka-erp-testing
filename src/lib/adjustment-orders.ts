// Where the pieces of one Stock Adjustment are now: which order took them, how
// many are still dead stock, how many were taken out again. Filled by the
// server (src/api/lib/adjustment-orders.ts) and shown as the Order column of
// the Adjustment History, on desktop and on the phone.
export type WentTo = {
  /** In the order they were taken. `no` is the order line, SO-2612-001-01. */
  orders: { no: string; salesOrderId: string; qty: number; at: string }[];
  /** Still dead stock. */
  onShelf: number;
  takenOut: { adjNo: string; qty: number }[];
};

/** `no` and `salesOrderId`: only on an order line, for the link. */
export type WentToLine = { key: string; text: string; no?: string; salesOrderId?: string; at?: string };

/** One line per place. A single piece needs no "x1". */
export function wentToLines(w: WentTo | undefined): WentToLine[] {
  if (!w) return [];
  const total = w.onShelf + [...w.orders, ...w.takenOut].reduce((n, x) => n + x.qty, 0);
  const times = (qty: number): string => (total > 1 ? ` x${qty}` : "");
  return [
    ...w.orders.map((o) => ({ key: `so-${o.no}`, text: `${o.no}${times(o.qty)}`, no: o.no, salesOrderId: o.salesOrderId, at: o.at })),
    ...(w.onShelf > 0 ? [{ key: "shelf", text: `Dead stock${times(w.onShelf)}` }] : []),
    ...w.takenOut.map((t) => ({ key: `out-${t.adjNo}`, text: `Taken out${times(t.qty)}${t.adjNo ? ` by ${t.adjNo}` : ""}` })),
  ];
}
