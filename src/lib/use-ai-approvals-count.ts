// How many AI changes wait for this person's own Approve — the desktop top-bar
// badge and the phone header badge (owner 2026-12-16). Only the number:
// GET /api/mcp-admin/me/approvals/count once a minute (paused while the tab is
// hidden), and again whenever an Approve / Reject happens on this device.
import { useCallback, useEffect, useState } from "react";
import { BADGE_OFFSET_MS, everyMinute } from "@/lib/badge-schedule";
import { AI_APPROVALS_CHANGED } from "@/lib/ai-approvals";

export function useAiApprovalsCount(): number {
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
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch on mount
    void refresh();
    return everyMinute(BADGE_OFFSET_MS.aiApprovals, () => {
      if (!document.hidden) void refresh();
    });
  }, [refresh]);
  useEffect(() => {
    const on = () => void refresh();
    window.addEventListener(AI_APPROVALS_CHANGED, on);
    return () => window.removeEventListener(AI_APPROVALS_CHANGED, on);
  }, [refresh]);
  return waiting;
}
