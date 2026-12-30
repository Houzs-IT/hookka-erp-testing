// ---------------------------------------------------------------------------
// do-no-price: a delivery a part of which came back, where what stayed has no
// sales order line to take a price from. With nothing returned such a delivery
// is billed from the order itself; after a return the order's lines include
// what came back, so that road is closed, and the invoice used to be made and
// sent at RM 0. It is held instead: delivered, not invoiced, and it says why.
// An item whose order line says 0 is free, and is billed at 0.
// ---------------------------------------------------------------------------
import { loadReturnedLines } from "./do-all-returned";

type Line = { productCode?: string | null; productName?: string | null };

/** What the message calls the products: "Bed 2 (BED2)". */
export const productNames = (lines: Line[]): string =>
  [...new Set(lines.map((l) => {
    const code = l.productCode ?? "";
    const name = l.productName ?? "";
    return name && code && name !== code ? `${name} (${code})` : name || code || "a line without a product";
  }))].join(", ");

export const noPriceRefusal = (doNo: string, products: string): string =>
  `${doNo} is delivered but not invoiced: part of it came back, and no sales order line gives a price for ${products}.`;

/** Whether anything of this delivery ever came back, re-delivered or not. */
export async function hadReturn(db: Parameters<typeof loadReturnedLines>[0], doId: string): Promise<boolean> {
  return (await loadReturnedLines(db, [doId])).length > 0;
}
