import { useCachedJson } from "@/lib/cached-fetch";
import { usePermissions } from "@/lib/use-permission";
import { PV_COUNTS, PV_LIST, type DocCounts } from "@/lib/use-paged-docs";
import { buildOlderPayments, type FundTransferLike, type OlderPayment, type OtherPaymentLike, type SupplierPaymentLike } from "../../lib/older-payments";

// ---- the older money-out documents the desktop list merges in (read-only on the phone; see lib/older-payments.ts) ---------

type ArrOrEnv<T> = T[] | { success?: boolean; data?: T[] } | null;
const unwrap = <T,>(j: ArrOrEnv<T>): T[] => (Array.isArray(j) ? j : j && j.success !== false ? j.data ?? [] : []);

export const SP_URL = "/api/supplier-payments";
export const OCP_URL = "/api/accounting/other-party-payments?type=CREDITOR";
export const FT_URL = "/api/accounting/fund-transfers";

/**
 * The desktop's other three money-out sources, merged as the desktop does and de-duplicated against the voucher numbers.
 * Supplier payments need `invoices:read` (their own endpoint's gate): without it that source is skipped and `spBlocked` says so.
 * `partial` = a source that was asked for failed, so the list may be missing documents.
 */
export function useOlderPayments(enabled: boolean): { rows: OlderPayment[]; loading: boolean; partial: boolean; spBlocked: boolean; refresh: () => void } {
  const { hasPermission } = usePermissions();
  const spBlocked = !hasPermission("invoices", "read");
  const pv = useCachedJson<{ data?: { pvNo?: string }[]; nextCursor?: string | null }>(enabled ? PV_LIST : null);
  // More vouchers than the list first holds: the numbers of all the AP ones come with the counts.
  const all = useCachedJson<{ data?: DocCounts }>(pv.data?.nextCursor ? PV_COUNTS : null);
  const sp = useCachedJson<ArrOrEnv<SupplierPaymentLike>>(enabled && !spBlocked ? SP_URL : null);
  const ocp = useCachedJson<ArrOrEnv<OtherPaymentLike>>(enabled ? OCP_URL : null);
  const ft = useCachedJson<ArrOrEnv<FundTransferLike>>(enabled ? FT_URL : null);
  const voucherNos = new Set([...(pv.data?.data ?? []).map((r) => r.pvNo ?? "").filter(Boolean), ...(all.data?.data?.apNos ?? [])]);
  const waiting = enabled && ((pv.loading && !pv.data) || (all.loading && !all.data) || (!spBlocked && sp.loading && !sp.data) || (ocp.loading && !ocp.data) || (ft.loading && !ft.data));
  const ready = enabled && !waiting;
  return {
    rows: ready ? buildOlderPayments(voucherNos, unwrap(sp.data), unwrap(ocp.data), unwrap(ft.data)) : [],
    loading: waiting,
    partial: enabled && (!!pv.error || !!all.error || (!spBlocked && !!sp.error) || !!ocp.error || !!ft.error),
    spBlocked,
    refresh: () => { pv.refresh(); all.refresh(); if (!spBlocked) sp.refresh(); ocp.refresh(); ft.refresh(); },
  };
}
