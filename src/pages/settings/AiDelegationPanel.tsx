// ---------------------------------------------------------------------------
// AiDelegationPanel.tsx — "Away? Let someone approve for you" in Settings ›
// AI Connector › Approvals (PR C, owner 2026-12-17, design Main.dc.html).
//
//   none    a small button "Away? Let someone approve for you"
//   open    the form: Who (a colleague), Until (max 30 days), an optional note
//   active  the chip "Approvals go to <colleague> until <date>" with Stop
//
// Also: "You approve for <owner> until <date>" when this person is someone's
// delegate, and the decisions colleagues made for this person (both names).
// Every rule is enforced on the server (lib/mcp-delegation.ts); this only asks.
// ---------------------------------------------------------------------------
import { humanizeError, serverWords } from "@/lib/humanize-error";
import { useCallback, useEffect, useState } from "react";
import { useToast } from "@/components/ui/toast";
import { AI_APPROVALS_CHANGED } from "@/lib/ai-approvals";
import { delegationMaxDay, delegationUntilLabel } from "@/lib/ai-delegation";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32] focus-visible:ring-offset-1";
const BTN = `inline-flex h-10 items-center justify-center whitespace-nowrap rounded-lg px-4 text-sm font-semibold disabled:opacity-50 ${FOCUS}`;
const SECONDARY = `${BTN} border border-[#D9D4C7] bg-white text-[#1F1D1A] hover:bg-[#FAF8F3]`;
const PRIMARY = `${BTN} bg-[#6B5C32] text-white hover:bg-[#574A27]`;
const MINI = `inline-flex h-8 items-center rounded-lg border border-[#D9D4C7] bg-white px-3 text-[13px] font-semibold text-[#1F1D1A] hover:bg-[#FAF8F3] disabled:opacity-50 ${FOCUS}`;
const FIELD = `h-10 rounded-lg border border-[#D9D4C7] bg-white px-2.5 text-sm text-[#1F1D1B] ${FOCUS}`;

type Mine = { id: string; delegateId: string; delegateName: string; endsAt: string; note: string; startedAt: string } | null;
type ForOther = { ownerId: string; ownerName: string; endsAt: string; note: string };
type Decision = { actionId: string; delegateName: string; decision: string; ok: boolean; title: string; at: string };
type State = { mine: Mine; forOthers: ForOther[]; decisions: Decision[] };

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { credentials: "include", headers: { "Content-Type": "application/json" }, ...init });
  const j = (await r.json().catch(() => null)) as { success?: boolean; data?: T; error?: string } | null;
  if (!r.ok || !j || j.success === false) throw new Error(serverWords(j?.error, r.status));
  return j.data as T;
}

/** `phone`: the screen already has its side padding, and the button is a full-width quiet second choice. */
export function AiDelegationPanel({ phone = false }: { phone?: boolean }) {
  const { toast } = useToast();
  const [st, setSt] = useState<State | null>(null);
  const [open, setOpen] = useState(false);
  const [people, setPeople] = useState<{ id: string; name: string }[] | null>(null);
  const [who, setWho] = useState("");
  const [until, setUntil] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setSt(await call<State>("/api/mcp-admin/me/delegation"));
    } catch {
      setSt({ mine: null, forOthers: [], decisions: [] });
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on open; state is set after the await
    void load();
  }, [load]);

  const openForm = () => {
    setOpen(true);
    if (!people)
      call<{ people: { id: string; name: string }[] }>("/api/mcp-admin/me/delegation/colleagues").then(
        (d) => setPeople(d.people),
        () => setPeople([]),
      );
  };
  const changed = async () => {
    await load();
    window.dispatchEvent(new Event(AI_APPROVALS_CHANGED));
  };
  const start = async () => {
    setBusy(true);
    try {
      await call("/api/mcp-admin/me/delegation", { method: "POST", body: JSON.stringify({ delegateId: who, until, note }) });
      toast.success("Started. They can approve your AI changes until the day you picked.");
      setOpen(false);
      setWho("");
      setUntil("");
      setNote("");
      await changed();
    } catch (e) {
      toast.error(humanizeError(e));
    } finally {
      setBusy(false);
    }
  };
  const stop = async (id: string) => {
    setBusy(true);
    try {
      const d = await call<{ message: string }>(`/api/mcp-admin/me/delegation/${encodeURIComponent(id)}/stop`, { method: "POST", body: "{}" });
      toast.success(d.message);
      await changed();
    } catch (e) {
      toast.error(humanizeError(e));
    } finally {
      setBusy(false);
    }
  };

  if (!st) return null;
  return (
    <div className={`flex flex-col gap-3 pt-3.5 ${phone ? "" : "px-5"}`} data-testid="ai-delegation">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {st.forOthers.map((f) => (
          <span key={f.ownerId} className="inline-flex items-center rounded-full bg-[#6B5C32]/10 px-3 py-1 text-[13px] font-semibold text-[#4D4224]">
            You approve for {f.ownerName} {delegationUntilLabel(f.endsAt)}
          </span>
        ))}
        {!st.mine && !open && (
          <button type="button" className={phone ? `min-h-11 w-full rounded-2xl px-4 py-2 text-center text-sm font-semibold text-[#6B5C32] ${FOCUS}` : MINI} onClick={openForm}>
            Away? Let someone approve for you
          </button>
        )}
        {st.mine && (
          <span className="inline-flex items-center gap-2 rounded-full bg-[#2563EB]/10 py-1 pl-3 pr-1 text-[13px] font-semibold text-[#1E40AF]">
            Approvals go to {st.mine.delegateName} {delegationUntilLabel(st.mine.endsAt)}
            <button type="button" className={MINI} disabled={busy} onClick={() => void stop(st.mine!.id)}>
              Stop
            </button>
          </span>
        )}
      </div>

      {open && !st.mine && (
        <div className="flex flex-col gap-3 rounded-lg border border-[#E2DDD8] bg-[#FAF8F3] p-4">
          <b>Let a colleague approve your AI changes while you are away</b>
          <div className="flex flex-wrap gap-3">
            <label className="flex flex-1 basis-[220px] flex-col gap-0.5 text-xs text-[#5A5550]">
              Who
              <select className={FIELD} value={who} onChange={(e) => setWho(e.target.value)}>
                <option value="">{people ? "Pick a colleague" : "Loading…"}</option>
                {(people ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex shrink basis-[180px] flex-col gap-0.5 text-xs text-[#5A5550]">
              Until (max 30 days)
              <input type="date" className={FIELD} value={until} min={delegationMaxDay(0)} max={delegationMaxDay(30)} onChange={(e) => setUntil(e.target.value)} />
            </label>
            <label className="flex flex-1 basis-[220px] flex-col gap-0.5 text-xs text-[#5A5550]">
              Note (optional)
              <input type="text" maxLength={300} className={FIELD} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. On leave, back on Monday" />
            </label>
          </div>
          <span className="text-xs text-[#5A5550]">
            They only see changes you said yes to, and can approve one only if they have the same access in Hookka. Payroll runs and payment vouchers can't be handed over. You can stop it any time; every approval is logged with both names.
          </span>
          <div className="flex justify-end gap-2">
            <button type="button" className={SECONDARY} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="button" className={PRIMARY} disabled={busy || !who || !until} onClick={() => void start()}>
              Start
            </button>
          </div>
        </div>
      )}

      {st.decisions.length > 0 && (
        <details className="text-[13px] text-[#55534E]">
          <summary className={`cursor-pointer font-semibold text-[#6B5C32] ${FOCUS}`}>Decided for you by a colleague ({st.decisions.length})</summary>
          <ul className="mt-1 space-y-0.5">
            {st.decisions.map((d) => (
              <li key={`${d.actionId}-${d.at}`}>
                {d.decision === "approve" ? (d.ok ? "✓ Approved" : "✗ Approve refused by the ERP") : "Rejected"} by {d.delegateName} · {new Date(d.at).toLocaleString("en-MY", { timeZone: "Asia/Kuala_Lumpur", dateStyle: "medium", timeStyle: "short" })} · {d.title}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
