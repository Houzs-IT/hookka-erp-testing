// ---------------------------------------------------------------------------
// Trade-finance draw derivation — PURE. Amounts are never stored: a draw is
// the live ledger family net on the TF account keyed by the drawing payment's
// sourceId, so voids/edits/restates are correct by construction. Stored state
// is only per-draw due dates (trade_finance_draws) and repayment allocations
// (trade_finance_repay_allocs) — see src/api/lib/trade-finance.ts.
//
// Identity the aging block prints and the tests pin:
//   Σ draw outstanding + unallocated = TF account ledger net.
// ---------------------------------------------------------------------------

export type TfLegRow = { sourceType: string; sourceId: string; debitSen: number; creditSen: number };
export type TfDrawMeta = { drawSourceId: string; drawDate: string; dueDate: string };
export type TfAlloc = { repayPaymentNo: string; drawSourceId: string; amountSen: number };
export type TfDraw = {
  drawSourceId: string;
  /** The drawing document's number, for people. Filled by the loaders; the source id of a voucher is internal. */
  drawNo?: string;
  drawDate: string;
  dueDate: string;
  /** Ledger family net for this draw INCLUDING interest and bank-charge legs. */
  amountSen: number;
  /** The interest portion of amountSen (net of `tf_interest%` legs), shown
      as its own column; principal = amountSen − interestSen − bankChargeSen. */
  interestSen: number;
  /** The bank-charge portion of amountSen (net of `tf_bank_charge%` legs),
      shown as its own column beside interest (DEV-63). */
  bankChargeSen: number;
  repaidSen: number;
  outstandingSen: number;
};

export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Interest charged on a draw posts `tf_interest` legs whose sourceId is
// `tfint-YYYY-MM-DD-<draw payment no>`; bank charges post `tf_bank_charge`
// legs under `tfbc-YYYY-MM-DD-<draw payment no>`. This gives back the draw's
// payment no for either.
export function tfInterestDrawId(sourceId: string): string {
  return sourceId.replace(/^tf(?:int|bc)-\d{4}-\d{2}-\d{2}-/, "");
}

// The two per-draw charge families folded into a draw's balance.
export function tfChargeKind(sourceType: string | null | undefined): "interest" | "bank_charge" | null {
  const base = String(sourceType ?? "").split(":")[0];
  if (base.startsWith("tf_interest")) return "interest";
  if (base.startsWith("tf_bank_charge")) return "bank_charge";
  return null;
}

export function deriveDraws(
  legs: TfLegRow[],
  metas: TfDrawMeta[],
  allocs: TfAlloc[],
  repayNos: Set<string>,
): { draws: TfDraw[]; accountNetSen: number; unallocatedSen: number } {
  const metaBy = new Map(metas.map((m) => [m.drawSourceId, m] as const));
  const repaidBy = new Map<string, number>();
  for (const a of allocs) repaidBy.set(a.drawSourceId, (repaidBy.get(a.drawSourceId) ?? 0) + (Number(a.amountSen) || 0));
  const netBy = new Map<string, number>();
  // Interest charged on a draw posts `tf_interest` legs whose sourceId is
  // `tfint-YYYY-MM-DD-<draw payment no>` (the date part makes the leg
  // self-dated for doc-date). Fold each into ITS DRAW's family net, so
  // outstanding, repayment clamps and the identity include interest
  // automatically; tracked separately only for display. Bank charges
  // (`tf_bank_charge`, `tfbc-<date>-<draw>`) fold in the same way.
  const interestBy = new Map<string, number>();
  const bankChargeBy = new Map<string, number>();
  let accountNetSen = 0;
  for (const l of legs) {
    const net = (Number(l.creditSen) || 0) - (Number(l.debitSen) || 0);
    accountNetSen += net;
    const kind = tfChargeKind(l.sourceType);
    const key = kind ? tfInterestDrawId(l.sourceId) : l.sourceId;
    netBy.set(key, (netBy.get(key) ?? 0) + net);
    if (kind === "interest") interestBy.set(key, (interestBy.get(key) ?? 0) + net);
    if (kind === "bank_charge") bankChargeBy.set(key, (bankChargeBy.get(key) ?? 0) + net);
  }
  const draws: TfDraw[] = [];
  for (const [sourceId, net] of netBy) {
    if (net <= 0 || repayNos.has(sourceId)) continue;
    const meta = metaBy.get(sourceId);
    const repaidSen = repaidBy.get(sourceId) ?? 0;
    draws.push({
      drawSourceId: sourceId,
      drawDate: meta?.drawDate ?? "",
      dueDate: meta?.dueDate ?? "",
      amountSen: net,
      interestSen: interestBy.get(sourceId) ?? 0,
      bankChargeSen: bankChargeBy.get(sourceId) ?? 0,
      repaidSen,
      outstandingSen: net - repaidSen,
    });
  }
  draws.sort(
    (a, b) => (a.dueDate || "9999").localeCompare(b.dueDate || "9999") || a.drawDate.localeCompare(b.drawDate),
  );
  const unallocatedSen = accountNetSen - draws.reduce((s, d) => s + d.outstandingSen, 0);
  return { draws, accountNetSen, unallocatedSen };
}

export function tfBucketOf(dueDate: string, todayIso: string): "notDue" | "d1_30" | "d31_60" | "d61_90" | "over90" {
  if (!dueDate || dueDate >= todayIso) return "notDue";
  const days = Math.round((Date.parse(`${todayIso}T00:00:00Z`) - Date.parse(`${dueDate}T00:00:00Z`)) / 86400000);
  if (days <= 30) return "d1_30";
  if (days <= 60) return "d31_60";
  if (days <= 90) return "d61_90";
  return "over90";
}

export function tfTotals(draws: TfDraw[], todayIso: string) {
  const t = { notDue: 0, d1_30: 0, d31_60: 0, d61_90: 0, over90: 0, total: 0 };
  for (const d of draws) {
    t[tfBucketOf(d.dueDate, todayIso)] += d.outstandingSen;
    t.total += d.outstandingSen;
  }
  return t;
}

// A line's limit (owner 2026-10-20 「暂时rm300,000」, Settings › Trade Finance
// Lines): what is drawn and not repaid — the line's account balance — against
// the limit the owner keys. No limit set → no figure, no warning.
export function tfLineRoom(limitSen: number | null | undefined, usedSen: number): { limitSen: number; usedSen: number; availableSen: number } | null {
  if (limitSen == null || !Number.isFinite(limitSen)) return null;
  return { limitSen, usedSen, availableSen: limitSen - usedSen };
}

/** The warning a drawdown gets when it takes the line over its limit — null
 *  when it fits, or when the line has no limit. A warning, never a block: the
 *  bank decides what it lends. */
export function tfOverLimitWarning(o: {
  limitSen: number | null | undefined; usedSen: number; drawSen: number; lenderName: string; fmt: (sen: number) => string;
}): string | null {
  const room = tfLineRoom(o.limitSen, o.usedSen);
  if (!room || !(o.drawSen > 0) || o.usedSen + o.drawSen <= room.limitSen) return null;
  return `Over the ${o.lenderName} limit of ${o.fmt(room.limitSen)}: ${o.fmt(Math.max(0, room.availableSen))} is left and this drawdown is ${o.fmt(o.drawSen)}.`;
}

export function clampRepayAlloc(outstandingSen: number, paySen: number): { ok: boolean; error?: string } {
  if (!(paySen > 0)) return { ok: false, error: "allocation must be positive" };
  if (paySen > outstandingSen) return { ok: false, error: "allocation exceeds the draw's outstanding balance" };
  return { ok: true };
}

/** What a drawdown paid the supplier: the drawdown less the interest and bank
 *  charges recorded on it. */
export function tfPrincipalSen(d: { amountSen: number; interestSen: number; bankChargeSen: number }): number {
  return d.amountSen - d.interestSen - d.bankChargeSen;
}

/** A line's card on Creditor Aging (owner 2026-10-21 「我希望在creditor aging
 *  那边有card 可以看到」): used = the line's balance (drawn and not repaid,
 *  interest and charges included — as Settings › Trade Finance Lines shows it),
 *  what is still available under its limit (null = no limit set), the share
 *  used, and the check the owner reads at a glance — Σ drawdown outstanding +
 *  unallocated = the line's account balance. */
export function tfLineSummary(s: {
  limitSen?: number | null;
  accountNetSen: number;
  unallocatedSen: number;
  totals: { total: number };
}): { usedSen: number; limitSen: number | null; availableSen: number | null; pct: number | null; over: boolean; drawsSen: number; ties: boolean } {
  const room = tfLineRoom(s.limitSen ?? null, s.accountNetSen);
  const drawsSen = s.totals.total + s.unallocatedSen;
  return {
    usedSen: s.accountNetSen,
    limitSen: room?.limitSen ?? null,
    availableSen: room?.availableSen ?? null,
    pct: room && room.limitSen > 0 ? Math.round((room.usedSen / room.limitSen) * 100) : null,
    over: !!room && room.availableSen < 0,
    drawsSen,
    ties: drawsSen === s.accountNetSen,
  };
}
