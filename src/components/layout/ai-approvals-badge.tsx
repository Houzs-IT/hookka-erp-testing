// ---------------------------------------------------------------------------
// ai-approvals-badge.tsx — owner 2026-12-16: a high-risk change an AI app
// prepared waits for the person's own Approve on Settings › AI Connector, and
// people did not find that list. The top bar now says how many wait, for every
// signed-in person, and links straight to it. Shows nothing when none wait.
// Polls the count once a minute (paused while the tab is hidden), and again
// when the approvals list on the page decides one (AI_APPROVALS_CHANGED).
// ---------------------------------------------------------------------------
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ShieldCheck } from "lucide-react";
import { useInterval } from "@/lib/scheduler";
import { AI_APPROVALS_CHANGED, AI_APPROVALS_HREF, aiApprovalsLabel } from "@/lib/ai-approvals";

export function AiApprovalsBadge() {
  const [waiting, setWaiting] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const r = await fetch("/api/mcp-admin/me/approvals/count", { credentials: "include" });
      if (!r.ok) return;
      const j = (await r.json().catch(() => null)) as { data?: { waiting?: number } } | null;
      setWaiting(Number(j?.data?.waiting) || 0);
    } catch {
      // A badge is a nudge: a failed poll keeps the last known number.
    }
  }, []);

  useInterval(() => void refresh(), 60_000, { runImmediately: true });

  useEffect(() => {
    const on = () => void refresh();
    window.addEventListener(AI_APPROVALS_CHANGED, on);
    return () => window.removeEventListener(AI_APPROVALS_CHANGED, on);
  }, [refresh]);

  if (waiting <= 0) return null;
  const label = aiApprovalsLabel(waiting);
  return (
    <Link
      to={AI_APPROVALS_HREF}
      // Already on the page: the router does not scroll to a hash by itself.
      onClick={() => requestAnimationFrame(() => document.getElementById("ai-approvals")?.scrollIntoView({ block: "start" }))}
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
