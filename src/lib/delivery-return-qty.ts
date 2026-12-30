// What is still returnable on each delivery-order line (HK-0110).
//
// Returns are recorded per production order, not per DO line, so a production
// order's already-returned quantity is split across the DO lines carrying it,
// in line order. Two lines with the same production order are then not each
// reduced by the whole amount. Used by the "New return" picker (default / max
// quantity) and by the invoice (what is still billable after returns).
export function returnableByLine(
  lines: { productionOrderId?: string | null; quantity?: number | null }[],
  returnedByPo: Map<string, number>,
): number[] {
  const left = new Map(returnedByPo);
  return lines.map((l) => {
    const delivered = Math.max(0, Number(l.quantity) || 0);
    const po = l.productionOrderId ?? "";
    if (!po) return delivered;
    const used = Math.min(left.get(po) ?? 0, delivered);
    left.set(po, (left.get(po) ?? 0) - used);
    return delivered - used;
  });
}

/** One line of a delivery return, as the "did everything come back" rule reads it. */
export type ReturnedLine = {
  productionOrderId: string | null;
  productCode: string;
  quantity: number;
};

const sumBy = (rows: ReturnedLine[], key: (r: ReturnedLine) => string): Map<string, number> => {
  const m = new Map<string, number>();
  for (const r of rows) {
    const k = key(r);
    if (k) m.set(k, (m.get(k) ?? 0) + (Number(r.quantity) || 0));
  }
  return m;
};

export const returnedQtyByPo = (returned: ReturnedLine[]): Map<string, number> =>
  sumBy(returned, (r) => r.productionOrderId ?? "");

/**
 * True when nothing of the delivery stayed with the customer, so there is
 * nothing to bill. An old line without a production order is matched by its
 * product code: its return has no production order either.
 */
export function everythingCameBack(
  lines: { productionOrderId?: string | null; productCode?: string | null; quantity?: number | null }[],
  returned: ReturnedLine[],
): boolean {
  if (returned.length === 0 || !lines.some((l) => Number(l.quantity) > 0)) return false;
  const withPo = returnableByLine(lines, returnedQtyByPo(returned));
  const old = lines.map((l) =>
    l.productionOrderId ? { quantity: 0 } : { productionOrderId: l.productCode, quantity: l.quantity },
  );
  const withoutPo = returnableByLine(old, sumBy(returned, (r) => (r.productionOrderId ? "" : r.productCode)));
  return lines.every((l, i) => (l.productionOrderId ? withPo[i] : withoutPo[i]) === 0);
}

export const cameBackRefusal = (doNo: string): string =>
  `Everything on ${doNo} came back: there is nothing to invoice.`;

/** What stayed is billed already; the rest is not with the customer. */
export const restCameBackRefusal = (doNo: string): string =>
  `What stayed with the customer on ${doNo} is already invoiced. The rest came back: invoice it once it is re-delivered.`;
