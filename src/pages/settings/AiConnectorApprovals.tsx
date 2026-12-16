// ---------------------------------------------------------------------------
// AiConnectorApprovals.tsx — owner 2026-12-15: a HIGH-RISK change an AI app
// prepared (and the person said yes to in chat) is not done until the person
// presses Approve here, in their own Hookka session. Every staff member sees
// only their own. Rendered from AiConnector.tsx.
//
// Owner 2026-12-16: always shown, for every signed-in person, at the top of
// the page (anchor #ai-approvals — the link confirm_action gives the AI and the
// top-bar badge point here), with an empty state that says what it is for.
// ---------------------------------------------------------------------------
import { useCallback, useEffect, useRef, useState } from "react";
import { useToast } from "@/components/ui/toast";
import { AI_APPROVALS_CHANGED } from "@/lib/ai-approvals";

type Approval = {
  id: string;
  state: "waiting" | "approved" | "failed" | "rejected" | "expired";
  title: string;
  lines: string[];
  notes: string[];
  calls: string[];
  /** Exactly what runs: method, path and the full body, never shortened. */
  requests?: { method: string; path: string; body: unknown }[];
  waitingSince: string;
  expiresAt: string;
  result: string;
};

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32] focus-visible:ring-offset-1";
const STATE: Record<Approval["state"], { label: string; cls: string }> = {
  waiting: { label: "Waiting for you", cls: "bg-[#FAEFCB] text-[#9C6F1E]" },
  approved: { label: "Approved — done", cls: "bg-[#E7F3EC] text-[#1E6B3F]" },
  failed: { label: "Approved — the ERP refused it", cls: "bg-[#FDECEA] text-[#B42318]" },
  rejected: { label: "Rejected", cls: "bg-[#F3F4F6] text-[#55534E]" },
  expired: { label: "Expired", cls: "bg-[#F3F4F6] text-[#55534E]" },
};

function when(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  return new Date(t).toLocaleString("en-MY", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { credentials: "include", headers: { "Content-Type": "application/json" }, ...init });
  const j = (await r.json().catch(() => null)) as { success?: boolean; data?: T; error?: string } | null;
  if (!r.ok || !j || j.success === false) throw new Error(j?.error || `HTTP ${r.status}`);
  return j.data as T;
}

export function AiConnectorApprovals() {
  const { toast } = useToast();
  const [rows, setRows] = useState<Approval[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const ref = useRef<HTMLElement>(null);

  const load = useCallback(async () => {
    try {
      const d = await call<{ approvals: Approval[] }>("/api/mcp-admin/me/approvals");
      setRows(d.approvals);
    } catch {
      setRows([]);
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on open; state is set after the await
    void load();
  }, [load]);
  // Opened from the link (#ai-approvals): bring the list into view once it is
  // filled, since the page above it loads at the same time and shifts it.
  const loaded = rows !== null;
  useEffect(() => {
    if (loaded && window.location.hash === "#ai-approvals") ref.current?.scrollIntoView({ block: "start" });
  }, [loaded]);

  const decide = async (id: string, what: "approve" | "reject") => {
    setBusy(id);
    try {
      const d = await call<{ message: string }>(`/api/mcp-admin/me/approvals/${encodeURIComponent(id)}/${what}`, { method: "POST", body: "{}" });
      toast.success(d.message.split("\n")[0]);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      await load();
      window.dispatchEvent(new Event(AI_APPROVALS_CHANGED));
    }
  };

  const waiting = (rows ?? []).filter((r) => r.state === "waiting");
  return (
    <section ref={ref} id="ai-approvals" aria-labelledby="ai-approvals-title" className="scroll-mt-20 overflow-hidden rounded-xl border border-[#EADFC2] bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#EFEBE2] bg-[#FBF7EC] px-5 py-4">
        <h2 id="ai-approvals-title" className="text-base font-bold">
          AI changes waiting for your approval{rows ? ` (${waiting.length})` : ""}
        </h2>
        <span className="text-[13px] text-[#55534E]">High-risk changes you said yes to in Claude or ChatGPT. Nothing is changed until you press Approve here.</span>
      </div>
      {!rows && <p className="px-5 py-4 text-sm text-[#6B6B66]">Loading…</p>}
      {rows?.length === 0 && (
        <div className="space-y-1 px-5 py-4 text-sm text-[#55534E]">
          <p className="font-semibold text-[#1F1D1A]">Nothing waiting for you.</p>
          <p>
            When you ask Claude or ChatGPT for a high-risk change in Hookka (cancel, void, money, salary, users and access, or a mass change) and say yes in the chat, it is not done yet: it appears here, and only your own Approve on this page makes the change. Reject drops it; after 60 minutes it expires. The AI gives you a direct link to this list.
          </p>
        </div>
      )}
      {(rows ?? []).map((r) => (
        <div key={r.id} className="space-y-2 border-t border-[#EFEBE2] px-5 py-3.5 first:border-t-0">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 basis-[420px] space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${STATE[r.state].cls}`}>{STATE[r.state].label}</span>
                <span className="text-xs text-[#6B6B66]">
                  {when(r.waitingSince)}
                  {r.state === "waiting" ? ` · until ${when(r.expiresAt)}` : ""}
                </span>
              </div>
              <div className="text-[15px] font-semibold">{r.title}</div>
              {r.lines.length > 0 && (
                <ul className="list-disc pl-5 text-[13px] text-[#3D3B36]">
                  {r.lines.map((l, i) => (
                    <li key={i}>{l}</li>
                  ))}
                </ul>
              )}
              {r.notes.map((n, i) => (
                <p key={i} className="text-[13px] text-[#55534E]">
                  {n}
                </p>
              ))}
              {r.calls.length > 0 && <p className="font-mono text-xs text-[#6B6B66]">{r.calls.join(" · ")}</p>}
              {r.state === "waiting" && (r.requests?.length ?? 0) > 0 && (
                <details className="text-xs">
                  <summary className={`cursor-pointer text-[#6B5C32] ${FOCUS}`}>Exactly what runs (full request)</summary>
                  {r.requests!.map((q, i) => (
                    <pre key={i} className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-md bg-[#F7F5F0] p-2 font-mono text-[11px] text-[#3D3B36]">
                      {`${q.method} ${q.path}\n${JSON.stringify(q.body, null, 2)}`}
                    </pre>
                  ))}
                </details>
              )}
              {r.result && <p className="text-[13px] text-[#55534E]">{r.result}</p>}
            </div>
            {r.state === "waiting" && (
              <div className="flex shrink-0 gap-2">
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void decide(r.id, "reject")}
                  className={`h-9 rounded-lg border border-[#D9D4C7] bg-white px-4 text-sm font-semibold text-[#3D3B36] disabled:opacity-50 ${FOCUS}`}
                >
                  Reject
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void decide(r.id, "approve")}
                  className={`h-9 rounded-lg bg-[#9A3B2E] px-4 text-sm font-semibold text-white disabled:opacity-50 ${FOCUS}`}
                >
                  {busy === r.id ? "Working…" : "Approve"}
                </button>
              </div>
            )}
          </div>
        </div>
      ))}
    </section>
  );
}
