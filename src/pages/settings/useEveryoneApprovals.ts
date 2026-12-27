// useEveryoneApprovals — Super Admin "Everyone" view of Settings › AI Connector
// › Approvals (owner 2026-12-17): every person's AI changes, and Stop on
// someone else's waiting one, or several. The server refuses anyone but a Super Admin and
// any AI token (lib/mcp-approval-oversight.ts); it never approves for others.
import { humanizeError, serverWords } from "@/lib/humanize-error";
import { useCallback, useEffect, useState } from "react";
import { AI_APPROVALS_CHANGED } from "@/lib/ai-approvals";

export type EveryoneRow = {
  id: string;
  ownerId: string;
  ownerName: string;
  ownerLogin?: string;
  /** The Super Admin's own change: approve it in Mine (Stop is for other people's). */
  mine?: boolean;
  state: "waiting" | "approved" | "failed" | "rejected" | "expired" | "running" | "interrupted";
  /** A bulk change: how many rows, and how many are done. */
  bulkRows?: number;
  rowsDone?: number;
  tier: "high" | "normal";
  module: string;
  title: string;
  pairs: { doc: string; field: string; before: string; after: string }[];
  waitingSince: string;
  expiresAt: string;
  decidedBy: string;
  decidedAs: "" | "person" | "stand-in" | "super-admin";
  /** Why it was not saved. */
  result?: string;
  doneSince?: boolean;
};

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { credentials: "include", headers: { "Content-Type": "application/json" }, ...init });
  const j = (await r.json().catch(() => null)) as { success?: boolean; data?: T; error?: string } | null;
  if (!r.ok || !j || j.success === false) throw new Error(serverWords(j?.error, r.status));
  return j.data as T;
}

export function useEveryoneApprovals(enabled: boolean) {
  const [rows, setRows] = useState<EveryoneRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setRows((await call<{ approvals: EveryoneRow[] }>("/api/mcp-admin/me/approvals/everyone")).approvals);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch when the view opens; state is set after the await
    if (enabled) void load();
  }, [enabled, load]);
  const stop = useCallback(
    async (id: string): Promise<string> => {
      setBusy(id);
      try {
        return (await call<{ message: string }>(`/api/mcp-admin/me/approvals/${encodeURIComponent(id)}/stop`, { method: "POST", body: "{}" })).message;
      } finally {
        setBusy(null);
        await load();
        window.dispatchEvent(new Event(AI_APPROVALS_CHANGED));
      }
    },
    [load],
  );
  /** The ticked ones, each through the same Stop; one that is refused does not hold up the others. */
  const stopMany = useCallback(
    async (ids: string[]): Promise<{ done: number; errors: string[] }> => {
      setBusy("*");
      const errors: string[] = [];
      try {
        for (const id of ids) {
          try {
            await call(`/api/mcp-admin/me/approvals/${encodeURIComponent(id)}/stop`, { method: "POST", body: "{}" });
          } catch (e) {
            errors.push(humanizeError(e));
          }
        }
        return { done: ids.length - errors.length, errors };
      } finally {
        setBusy(null);
        await load();
        window.dispatchEvent(new Event(AI_APPROVALS_CHANGED));
      }
    },
    [load],
  );
  return { rows, failed, load, busy, stop, stopMany };
}

/** "✓ Approved by Ali (stand-in)" / "Stopped by Super Admin Wei" / "Waiting for Violet". */
export function everyoneStatus(r: EveryoneRow): { text: string; cls: string } {
  if (r.state === "waiting") return { text: `Waiting for ${r.ownerName.trim() || "an unknown account"}`, cls: "text-[#7A5410]" };
  if (r.state === "expired") return { text: "Expired", cls: "text-[#5A5550]" };
  const by = r.decidedBy ? ` by ${r.decidedBy}${r.decidedAs === "stand-in" ? " (stand-in)" : ""}` : "";
  if (r.state === "approved") return { text: `✓ Approved${by}`, cls: "text-[#15803D]" };
  const of = r.bulkRows ? ` — ${r.rowsDone ?? 0} of ${r.bulkRows} rows` : "";
  if (r.state === "running") return { text: `Running for ${r.ownerName}${of}`, cls: "text-[#8A6A1F]" };
  if (r.state === "interrupted") return { text: `Stopped part way${of}; ${r.ownerName} can continue it`, cls: "text-[#B42318]" };
  if (r.state === "failed" && r.doneSince) return { text: "Not saved then — completed since", cls: "text-[#15803D]" };
  if (r.state === "failed") return { text: `Approved${by}, but not saved`, cls: "text-[#B42318]" };
  return { text: r.decidedAs === "super-admin" ? `Stopped by Super Admin ${r.decidedBy}` : `Rejected${by}`, cls: "text-[#5A5550]" };
}
