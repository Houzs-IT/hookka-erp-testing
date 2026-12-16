// ---------------------------------------------------------------------------
// ai-approvals-badge.tsx — owner 2026-12-16: a high-risk change an AI app
// prepared waits for the person's own Approve on Settings › AI Connector, and
// people did not find that list. The top bar now says how many wait, for every
// signed-in person, and links straight to it. Shows nothing when none wait.
// Polls the count once a minute (paused while the tab is hidden), and again
// when the approvals list on the page decides one (AI_APPROVALS_CHANGED).
// ---------------------------------------------------------------------------
import { Link } from "react-router-dom";
import { ShieldCheck } from "lucide-react";
import { AI_APPROVALS_HREF, AI_APPROVALS_MOBILE_HREF, aiApprovalsLabel, isPhoneViewport } from "@/lib/ai-approvals";
import { useAiApprovalsCount } from "@/lib/use-ai-approvals-count";

export function AiApprovalsBadge() {
  const waiting = useAiApprovalsCount();
  if (waiting <= 0) return null;
  const label = aiApprovalsLabel(waiting);
  return (
    <Link
      // Opens the Approvals tab (the page follows the hash), or the phone screen on a phone.
      to={isPhoneViewport() ? AI_APPROVALS_MOBILE_HREF : AI_APPROVALS_HREF}
      title={label}
      aria-label={label}
      className="flex items-center gap-1.5 rounded-md border border-[#EADFC2] bg-[#FBF3DD] px-2.5 py-1.5 text-xs font-semibold text-[#7A5410] hover:bg-[#F6EACB] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32]"
    >
      <ShieldCheck className="h-4 w-4 shrink-0" />
      <span className="tabular-nums">{waiting}</span>
      <span className="hidden lg:inline">{waiting === 1 ? "AI change waiting for your approval" : "AI changes waiting for your approval"}</span>
    </Link>
  );
}
