// AI Connector approvals: shared by the top-bar badge and the settings page
// (owner 2026-12-16). Kept out of the component files for fast refresh.

/** Where the person approves a high-risk AI change (AiConnectorApprovals.tsx). */
export const AI_APPROVALS_HREF = "/settings/ai-connector#ai-approvals";
/** Fired by AiConnectorApprovals after an Approve / Reject so the badge updates at once. */
export const AI_APPROVALS_CHANGED = "hookka:ai-approvals-changed";

export function aiApprovalsLabel(n: number): string {
  return `${n} AI change${n === 1 ? "" : "s"} waiting for your approval`;
}

/** "auto-reorder" → "Auto reorder". */
export const niceModule = (m: string): string => m.replace(/-/g, " ").replace(/^\w/, (x) => x.toUpperCase());

/** "3 normal · 1 high-risk changes" — what one module's switches cover. */
export function moduleCounts(m: { normal: number; high: number }): string {
  return `${m.normal} normal · ${m.high} high-risk change${m.normal + m.high === 1 ? "" : "s"}`;
}
