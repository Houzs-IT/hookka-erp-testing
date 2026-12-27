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

/** The phone screen for the same list (src/pages/m/screens/AiApprovalsScreen.tsx). */
export const AI_APPROVALS_MOBILE_HREF = "/m/ai-approvals";

/** Is this a phone-sized screen (the /m app's breakpoint)? Used to send the approval link to /m. */
export function isPhoneViewport(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 767px)").matches;
}

/** "2 h 56 min left" / "56 min left" / "expired" for an approval's expiresAt. */
export function timeLeft(expiresAt: string, now = Date.now()): string {
  const t = Date.parse(expiresAt);
  if (Number.isNaN(t)) return "";
  const mins = Math.ceil((t - now) / 60000);
  if (mins <= 0) return "expired";
  const h = Math.floor(mins / 60);
  return h === 0 ? `${mins} min left` : `${h} h ${mins % 60} min left`;
}

/** "Expires 18:35" — Malaysia clock time of an ISO instant (the same instant the server compares). */
export function expiresClock(expiresAt: string): string {
  const t = Date.parse(expiresAt);
  if (Number.isNaN(t)) return "";
  return new Date(t + 8 * 3_600_000).toISOString().slice(11, 16);
}

/** Who raised a change, as a name and a sign-in. Both empty when the change was stored without an owner (before BUG-2026-12-18-844). */
export function raisedByParts(name?: string, login?: string): { name: string; login: string } {
  const n = (name ?? "").trim();
  const l = (login ?? "").trim();
  return { name: n || l, login: n && l && l !== n ? l : "" };
}

/** "Requested by: Violet (violet@…)" — the Hookka account whose AI connection asked for it. */
export function requestedByText(by: { name?: string; login?: string } | undefined | null): string {
  if (!by || (!by.name && !by.login)) return "";
  const name = by.name || by.login || "";
  return `Requested by: ${name}${by.login && by.login !== name ? ` (${by.login})` : ""}`;
}

/** Approvals tab filter (owner 2026-12-16): Waiting (default) / Done / Rejected / Expired. Done = approved, incl. ones the ERP refused. */
export type ApprovalFilter = "waiting" | "done" | "rejected" | "expired";
export const APPROVAL_FILTERS: { key: ApprovalFilter; label: string }[] = [
  { key: "waiting", label: "Waiting" },
  { key: "done", label: "Done" },
  { key: "rejected", label: "Rejected" },
  { key: "expired", label: "Expired" },
];
export function inFilter(state: string, f: ApprovalFilter): boolean {
  return f === "done" ? state === "approved" || state === "failed" || state === "running" || state === "interrupted" : state === f;
}

/** The inline confirm for "Approve all" — how many, and how many are high-risk. */
export function approveAllText(n: number, high: number): string {
  return `Approve ${n} change${n === 1 ? "" : "s"} at once? ${high} of them ${high === 1 ? "is" : "are"} high-risk. They run straight away, one after another, and each is logged.`;
}
export function rejectAllText(n: number, high: number): string {
  return `Reject ${n} change${n === 1 ? "" : "s"} (${high} high-risk)? Nothing will be changed. You can ask the AI again.`;
}

/** AI permissions presets (labels; the switch sets are built on the server, lib/mcp-switch-plan.ts). */
export const PRESETS: { key: "read" | "everyday" | "full"; name: string; help: string }[] = [
  { key: "read", name: "Read-only", help: "AI can look things up but change nothing." },
  { key: "everyday", name: "Everyday", help: "Normal changes in every module. No high-risk." },
  { key: "full", name: "Full access", help: "Everything, including high-risk. Each high-risk change still needs Approve." },
];
