// Is a supplier's bill number already on a voucher? Asked of the server, which
// looks at every voucher: the lists hold only the newest ones.
import type { KnownDoc } from "./scan-account-learn";

export async function vouchersWithBill(billNos: (string | null | undefined)[]): Promise<KnownDoc[]> {
  const nos = [...new Set(billNos.map((b) => (b ?? "").trim()).filter(Boolean))];
  if (nos.length === 0) return [];
  try {
    const res = await fetch(`/api/accounting/payment-vouchers/with-bill?${nos.map((n) => `no=${encodeURIComponent(n)}`).join("&")}`, { cache: "no-store" });
    const j = (await res.json()) as { success?: boolean; data?: KnownDoc[] };
    return j.success ? j.data ?? [] : [];
  } catch {
    return [];
  }
}
