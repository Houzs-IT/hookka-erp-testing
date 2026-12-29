/** The payment terms a supplier can be given, desktop and phone (owner 2026-12-29: 75, 90 and 120 days too).
 *  The Cash Flow forecast reads them with parseTermMonths, in whole months rounded: NET75 pays in the third month. */
export const SUPPLIER_TERMS = [
  { value: "COD", label: "COD" },
  { value: "NET15", label: "Net 15" },
  { value: "NET30", label: "Net 30" },
  { value: "NET45", label: "Net 45" },
  { value: "NET60", label: "Net 60" },
  { value: "NET75", label: "Net 75" },
  { value: "NET90", label: "Net 90" },
  { value: "NET120", label: "Net 120" },
] as const;

export type PaymentTerms = (typeof SUPPLIER_TERMS)[number]["value"];
