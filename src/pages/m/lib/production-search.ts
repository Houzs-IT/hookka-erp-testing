// Phone Production list search. Covers the fields the desktop search matches
// (haystackByPo in src/pages/production/index.tsx), plus Customer SO.
import type { PO } from "../screens/ProductionScreen";

/** `q` is already trimmed and lower-cased. */
export function matchesProductionSearch(po: PO, q: string): boolean {
  if (!q) return true;
  return [
    po.poNo,
    po.companySOId,
    po.customerSO,
    po.customerPOId,
    po.customerReference,
    po.productCode,
    po.productName,
    po.customerName,
    po.fabricCode,
    po.sizeLabel,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .includes(q);
}
