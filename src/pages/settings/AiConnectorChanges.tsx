// Settings › AI Connector › Activity › AI changes (owner 2026-12-16, PR B;
// Claude Design Main.dc.html). The changes the AI made, newest first, each
// with Undo while it can be put back: within 7 days, the person who made it or
// a Super Admin. Undo asks first, then prepares a reverse change that waits in
// Approvals for the person's own Approve — nothing is deleted, the original
// stays in the history (server: lib/mcp-undo.ts, /api/mcp-admin/me/ai-changes).
import { humanizeError } from "@/lib/humanize-error";
import { useCallback, useEffect, useState } from "react";
import { useToast } from "@/components/ui/toast";
import { AI_APPROVALS_CHANGED, niceModule } from "@/lib/ai-approvals";

export type AiChange = {
  id: string;
  at: string;
  userId: string;
  name: string;
  module: string;
  title: string;
  tier: string;
  status: "open" | "window_passed" | "cannot" | "undo_waiting" | "undone" | "is_undo";
  reason: string;
  putBack: string;
  undoOf: string;
  canUndo: boolean;
};

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32]";
const LABEL: Record<AiChange["status"], string> = {
  open: "",
  window_passed: "Undo window passed",
  cannot: "Can't undo automatically",
  undo_waiting: "Undo waiting for your Approve",
  undone: "Undone",
  is_undo: "Undo of an earlier change",
};

function when(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const today = new Date();
  const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return `Today ${hm}`;
  const days = Math.round((today.getTime() - t) / 86_400_000);
  return days <= 1 ? `Yesterday ${hm}` : `${days} days ago`;
}

export function AiConnectorChanges({ admin, who, onUndone }: { admin: boolean; who: string; onUndone?: () => void }) {
  const { toast } = useToast();
  const [rows, setRows] = useState<AiChange[] | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/mcp-admin/me/ai-changes${admin && who ? `?userId=${encodeURIComponent(who)}` : ""}`, { credentials: "include" });
      const j = (await r.json().catch(() => null)) as { data?: { rows?: AiChange[] } } | null;
      setRows(r.ok ? (j?.data?.rows ?? []) : []);
    } catch {
      setRows([]);
    }
  }, [admin, who]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on open / when the person filter changes; state is set after the await
    void load();
  }, [load]);

  const undo = async (id: string) => {
    setBusy(id);
    try {
      const r = await fetch(`/api/mcp-admin/me/ai-changes/${encodeURIComponent(id)}/undo`, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: "{}" });
      const j = (await r.json().catch(() => null)) as { data?: { message?: string }; error?: string } | null;
      if (!r.ok) throw new Error(humanizeError({ status: r.status, message: j?.error ?? "" }));
      toast.success(j?.data?.message ?? "Undo prepared. It waits for your Approve in Approvals.");
      window.dispatchEvent(new Event(AI_APPROVALS_CHANGED));
      onUndone?.();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setAsking(null);
      setBusy(null);
      await load();
    }
  };

  return (
    <section className="overflow-hidden rounded-xl border border-[#E6E1D6] bg-white" aria-labelledby="ai-changes-h">
      <div className="flex flex-wrap items-baseline gap-3 px-5 py-4">
        <h2 id="ai-changes-h" className="flex-1 text-base font-bold">
          {admin && !who ? "Changes the AI made for everyone" : "Changes the AI made"}
        </h2>
        <span className="text-[13px] text-[#5A5550]">Undo works for 7 days. It records a reverse change; nothing is deleted.</span>
      </div>
      {!rows && <p className="border-t border-[#EFEBE2] px-5 py-4 text-sm text-[#6B6B66]">Loading…</p>}
      {rows && rows.length === 0 && <p className="border-t border-[#EFEBE2] px-5 py-4 text-sm text-[#6B6B66]">No AI changes in the last 30 days.</p>}
      {(rows ?? []).map((c) => {
        const label = LABEL[c.status];
        return (
          <div key={c.id} data-status={c.status} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-[#EFEBE2] px-5 py-3">
            <span className="w-[90px] shrink-0 text-[13px] text-[#5A5550]">{when(c.at)}</span>
            <div className="min-w-0 flex-1 basis-[320px]">
              <div className="font-semibold">{c.title}</div>
              <div className="text-xs text-[#5A5550]">
                {[admin ? c.name || c.userId : "", c.module ? niceModule(c.module) : "", c.tier === "high" ? "high-risk" : "", c.status === "cannot" ? c.reason : ""].filter(Boolean).join(" · ")}
              </div>
            </div>
            {c.canUndo && asking !== c.id && (
              <button type="button" disabled={busy !== null} onClick={() => setAsking(c.id)} className={`h-8 rounded-lg border border-[#D9D4C7] bg-white px-3 text-[13px] font-semibold text-[#1F1D1A] hover:bg-[#F6F4EF] disabled:opacity-50 ${FOCUS}`}>
                Undo
              </button>
            )}
            {label && <span className={`text-xs font-semibold ${c.status === "undo_waiting" ? "text-[#7A5410]" : "text-[#8A8580]"}`}>{label}</span>}
            {asking === c.id && (
              <div role="alertdialog" aria-label="Confirm undo" className="flex w-full flex-wrap items-center gap-x-4 gap-y-2.5 rounded-[10px] border border-[#E9C8C1] bg-[#FBF1EF] px-3.5 py-3">
                <div className="min-w-0 flex-1 basis-[300px] text-[13px] text-[#7A2E24]">
                  <b>Put it back to {c.putBack || "what it was"}?</b> A reverse change is recorded and the original stays in history. Like any high-risk change, it waits for your Approve.
                </div>
                <div className="flex gap-2">
                  <button type="button" onClick={() => setAsking(null)} className={`h-9 rounded-lg border border-[#D9D4C7] bg-white px-3 text-sm font-semibold ${FOCUS}`}>
                    Cancel
                  </button>
                  <button type="button" disabled={busy !== null} onClick={() => void undo(c.id)} className={`h-9 rounded-lg bg-[#B42318] px-3 text-sm font-semibold text-white disabled:opacity-50 ${FOCUS}`}>
                    {busy === c.id ? "Working…" : "Undo change"}
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
