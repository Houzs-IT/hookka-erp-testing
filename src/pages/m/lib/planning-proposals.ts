// ===========================================================================
// Planning (mobile) — Schedule Proposals view rules. Pure (no React).
//
// The server returns at most 1,000 rows PER STATUS, ordered by sales-order
// reference (schedule-proposals.ts GET /), with no total and no paging. So a
// list of exactly 1,000 is "the first 1,000 by SO reference", never "all of
// them", and newer proposals can be missing. Paging the cards on the phone only
// limits how many are drawn; it does not fetch anything.
// ===========================================================================

/** The server's per-status row limit. */
export const PROPOSAL_SERVER_CAP = 1000;
/** Cards drawn per "Show more" step (desktop's page size). */
export const PROPOSAL_PAGE = 100;

export type ProposalLite = { status: string; decidedAt?: string | null; decidedBy?: string | null };

/** A loaded list this long may be cut short by the server. */
export const isCapped = (loaded: number): boolean => loaded >= PROPOSAL_SERVER_CAP;

/** "1,000 loaded" for a capped list, otherwise the plain count. */
export function loadedLabel(n: number): string {
  return isCapped(n) ? `${n.toLocaleString("en-US")} loaded` : String(n);
}

/** Chip count: a capped list reads "1,000 loaded", never an exact total (the warning below the chips explains why). */
export function chipCount(n: number, capped: boolean): string {
  return capped ? `${n.toLocaleString("en-US")} loaded` : String(n);
}

/** Capacity tab banner: "5 schedule proposals" + "pending · review on desktop"; a capped Pending list says it is incomplete. */
export function pendingBanner(n: number): { bold: string; rest: string } {
  if (isCapped(n)) {
    return { bold: `${n.toLocaleString("en-US")} schedule proposals loaded`, rest: "· the server limit may hide more" };
  }
  return { bold: `${n} schedule proposal${n === 1 ? "" : "s"}`, rest: "pending · review on desktop" };
}

/** More-sheet sub line for the Schedule Proposals row. */
export function pendingSub(n: number): string {
  if (isCapped(n)) return `${n.toLocaleString("en-US")} loaded, may be incomplete`;
  return n > 0 ? `${n} pending · approve on desktop` : "No pending proposals";
}

/** Which statuses came back at the cap, and the warning to show for the current filter. */
export function capState(rows: ProposalLite[], filter: string): { cappedStatuses: string[]; showWarning: boolean } {
  const per = new Map<string, number>();
  for (const r of rows) per.set(r.status, (per.get(r.status) ?? 0) + 1);
  const cappedStatuses = [...per.entries()].filter(([, n]) => isCapped(n)).map(([s]) => s);
  const showWarning = filter === "ALL" ? cappedStatuses.length > 0 : cappedStatuses.includes(filter);
  return { cappedStatuses, showWarning };
}

export const CAP_WARNING =
  "Incomplete list: the server sends at most 1,000 proposals per status, sorted by sales order, so newer proposals may be missing. “Show more” only reveals more of the 1,000 already loaded.";

/** Approved / Rejected card line: "Decided 15 Jul · Auto" (AGENT_AUTO is the agent), or "" when nothing is recorded. */
export function decidedLine(p: ProposalLite, fmt: (iso: string) => string): string {
  if (p.status === "PENDING" || !p.decidedAt) return "";
  const by = (p.decidedBy ?? "").trim();
  const who = !by ? "" : by.toUpperCase() === "AGENT_AUTO" ? "Auto" : by;
  return [`Decided ${fmt(p.decidedAt)}`, who].filter(Boolean).join(" · ");
}
