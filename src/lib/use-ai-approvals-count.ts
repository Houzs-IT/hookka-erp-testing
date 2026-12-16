// How many AI changes wait for this person's own Approve — the desktop top-bar
// badge and the phone header badge (owner 2026-12-16). Only the number:
// GET /api/mcp-admin/me/approvals/count once a minute (paused while the tab is
// hidden), and again whenever an Approve / Reject happens on this device.
import { useCallback, useEffect, useState } from "react";
import { useInterval } from "@/lib/scheduler";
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
  useInterval(() => void refresh(), 60_000, { runImmediately: true });
  useEffect(() => {
    const on = () => void refresh();
    window.addEventListener(AI_APPROVALS_CHANGED, on);
    return () => window.removeEventListener(AI_APPROVALS_CHANGED, on);
  }, [refresh]);
  return waiting;
}
