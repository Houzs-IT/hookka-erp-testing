// ---------------------------------------------------------------------------
// AiConnectorApprovals.tsx — the Approvals tab of Settings › AI Connector
// (owner 2026-12-15 / redesign 2026-12-16, Main.dc.html). A change an AI app
// prepared and the person said yes to in chat is not done until the person
// presses Approve here, in their own Hookka session. Every signed-in person
// sees only their own (anchor #ai-approvals: the link confirm_action gives the
// AI and the top-bar badge open this tab).
//
// Per row: HIGH-RISK / NORMAL tag, meta, title, before -> after from the stored
// before-read, a collapsed "Exactly what runs", Reject and Approve. "Approve
// all (n)" / "Reject all" appear when more than one waits, each behind an
// inline confirm that says how many and how many are high-risk; the server
// decides them one by one (claim, stale re-read, run, audit) and the outcome of
// each row is shown. Filter: Waiting (default) / Done / Rejected / Expired.
// ---------------------------------------------------------------------------
import { useEffect, useRef, useState } from "react";
import { useToast } from "@/components/ui/toast";
import { APPROVAL_FILTERS, approveAllText, expiresClock, inFilter, niceModule, rejectAllText, raisedByParts, requestedByText, timeLeft, type ApprovalFilter } from "@/lib/ai-approvals";
import { useAiApprovals, type Approval } from "./useAiApprovals";
import { AiDelegationPanel } from "./AiDelegationPanel";
import { forOwnerTag } from "@/lib/ai-delegation";
import { everyoneStatus, useEveryoneApprovals, type EveryoneRow } from "./useEveryoneApprovals";
import { AiConnectorBulkPreview } from "./AiConnectorBulkPreview";
import { pruneSelection, selectAllState, selectableIds, toggleAll, toggleOne } from "@/lib/ai-approval-select";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32] focus-visible:ring-offset-1";
const BTN = `inline-flex h-10 items-center justify-center whitespace-nowrap rounded-lg px-4 text-sm font-semibold disabled:opacity-50 ${FOCUS}`;
const SECONDARY = `${BTN} border border-[#D9D4C7] bg-white text-[#1F1D1A] hover:bg-[#FAF8F3]`;
const PRIMARY = `${BTN} bg-[#6B5C32] text-white hover:bg-[#574A27]`;
const DANGER = `${BTN} bg-[#9A3B2E] text-white hover:bg-[#82301F]`;

const DONE: Record<Approval["state"], { text: string; cls: string }> = {
  waiting: { text: "", cls: "" },
  approved: { text: "✓ Approved — done", cls: "text-[#15803D]" },
  failed: { text: "Approved — the ERP refused it", cls: "text-[#B42318]" },
  rejected: { text: "Rejected — nothing changed", cls: "text-[#55534E]" },
  expired: { text: "Expired — nothing changed", cls: "text-[#55534E]" },
  running: { text: "Approved — running", cls: "text-[#8A6A1F]" },
  interrupted: { text: "Stopped part way", cls: "text-[#B42318]" },
};

function ago(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}

/** The plain-language view: Order / Stage, then each change before → after, then what else the ERP does. */
export function PlainChange({ plain }: { plain: NonNullable<Approval["plain"]> }) {
  return (
    <div className="flex flex-col gap-1.5 text-[13px]">
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
        {plain.facts.map((f) => (
          <div key={f.label} className="contents">
            <dt className="text-[#5A5550]">{f.label}</dt>
            <dd className="font-semibold text-[#1F1D1A]">{f.value}</dd>
          </div>
        ))}
        {plain.changes.map((c) => (
          <div key={c.label} className="contents">
            <dt className="text-[#5A5550]">{c.label}</dt>
            <dd className="flex flex-wrap items-center gap-2">
              <span className="rounded-md bg-[#F7F5F0] px-2 py-0.5 text-[#5A5550]">{c.before}</span>
              <span aria-hidden="true" className="text-[#8A8580]">
                →
              </span>
              <span className="sr-only">changes to</span>
              <span className="rounded-md bg-[#6B5C32]/10 px-2 py-0.5 font-semibold text-[#4D4224]">{c.after}</span>
            </dd>
          </div>
        ))}
      </dl>
      {plain.effects.length > 0 && (
        <div>
          <div className="font-semibold text-[#7A2E24]">When it is completed, the ERP also:</div>
          <ul className="ml-4 list-disc text-[#3D3B36]">
            {plain.effects.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function ApprovalRow({ r, busy, onDecide, onRepropose, selected, onSelect }: { r: Approval; busy: boolean; onDecide: (id: string, what: "approve" | "reject") => void; onRepropose?: (id: string) => void; selected?: boolean; onSelect?: () => void }) {
  const high = r.tier === "high";
  const meta = [r.module ? niceModule(r.module) : "", ago(r.waitingSince), r.state === "waiting" ? `Expires ${expiresClock(r.expiresAt)} (${timeLeft(r.expiresAt)})` : r.state === "expired" ? `Expired ${expiresClock(r.expiresAt)}` : ""].filter(Boolean).join(" · ");
  const by = requestedByText(r.requestedBy);
  return (
    <div className={`flex flex-wrap items-center gap-x-5 gap-y-3 border-t border-[#EFEBE2] px-5 py-3.5 ${r.state === "waiting" ? "" : "opacity-70"} ${selected ? "bg-[#FBF7EC]" : ""}`}>
      {onSelect && (
        <input type="checkbox" checked={!!selected} disabled={busy} onChange={onSelect} aria-label={`Select: ${r.title}`} className={`h-5 w-5 shrink-0 cursor-pointer accent-[#6B5C32] ${FOCUS}`} />
      )}
      <div className="flex min-w-0 flex-1 basis-[420px] flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`rounded-full px-2.5 py-px text-xs font-bold ${high ? "bg-[#FBF1EF] text-[#7A2E24]" : "bg-[#6B5C32]/10 text-[#6B5C32]"}`}>{high ? "HIGH-RISK" : "NORMAL"}</span>
          {r.forOwner && <span className="rounded-full bg-[#2563EB]/10 px-2.5 py-px text-xs font-bold text-[#1E40AF]">{forOwnerTag(r.forOwner.name)}</span>}
          <span className="text-xs text-[#5A5550]">{meta}</span>
        </div>
        <div className="text-[15px] font-semibold">{r.title}</div>
        {by && <div className="text-xs text-[#5A5550]">{by}</div>}
        {(r.bulkRows ?? 0) > 0 && <AiConnectorBulkPreview title={r.title} rows={r.bulkRows ?? 0} pairs={r.pairs ?? []} results={r.rowResults} running={r.state === "running"} progress={r.state === "running" || r.state === "interrupted" ? r.bulkProgress : undefined} onRepropose={r.reproposable && onRepropose && !busy ? () => onRepropose(r.id) : undefined} />}
        {r.plain && <PlainChange plain={r.plain} />}
        {!r.plain &&
          !(r.bulkRows ?? 0) &&
          (r.pairs ?? []).map((p, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2 text-[13px]">
              <span className="text-[#5A5550]">
                {p.doc} · {p.field}
              </span>
              <span className="rounded-md bg-[#F7F5F0] px-2 py-0.5 text-[#5A5550] line-through">{p.before}</span>
              <span aria-hidden="true" className="text-[#8A8580]">
                →
              </span>
              <span className="sr-only">changes to</span>
              <span className="rounded-md bg-[#6B5C32]/10 px-2 py-0.5 font-semibold text-[#4D4224]">{p.after}</span>
            </div>
          ))}
        {!r.plain &&
          !(r.pairs ?? []).length &&
          !(r.bulkRows ?? 0) &&
          r.lines.map((l, i) => (
            <p key={i} className="text-[13px] text-[#3D3B36]">
              {l}
            </p>
          ))}
        {!r.plain &&
          r.notes.map((n, i) => (
            <p key={i} className="text-[13px] text-[#55534E]">
              {n}
            </p>
          ))}
        {r.state === "waiting" && (r.requests?.length ?? 0) > 0 && (
          <details className="text-xs text-[#6B5C32]">
            <summary className={`cursor-pointer ${FOCUS}`}>{r.plain ? "Technical details" : "Exactly what runs"}</summary>
            {r.requests!.map((q, i) => (
              <pre key={i} className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-md bg-[#F7F5F0] p-2 font-mono text-[11px] text-[#3D3B36]">
                {`${q.method} ${q.path}\n${JSON.stringify(q.body, null, 2)}`}
              </pre>
            ))}
          </details>
        )}
        {r.result && <p className="text-[13px] text-[#55534E]">{r.result}</p>}
        {r.state === "waiting" && r.blocked && (
          <p className="text-[13px] text-[#B42318]">
            You can't approve this: Hookka requires {r.blocked}, which you don't hold. It waits for {r.forOwner?.name ?? "the person"}.
          </p>
        )}
      </div>
      {r.state === "waiting" ? (
        <div className="flex shrink-0 flex-col items-end gap-1">
          {!r.blocked && <span className="text-xs font-semibold text-[#7A2E24]">Waiting for your Approve</span>}
          <div className="flex gap-2">
            <button type="button" disabled={busy} className={SECONDARY} onClick={() => onDecide(r.id, "reject")}>
              Reject
            </button>
            <button type="button" disabled={busy || !!r.blocked} className={PRIMARY} onClick={() => onDecide(r.id, "approve")}>
              Approve
            </button>
          </div>
        </div>
      ) : (
        <span className={`text-[13px] font-semibold ${DONE[r.state].cls}`}>{DONE[r.state].text}</span>
      )}
    </div>
  );
}

/** One row of the Super Admin "Everyone" view: person, tag, title, before → after, status, and Stop while it waits. */
function EveryoneRowView({ r, busy, onStop, onMine }: { r: EveryoneRow; busy: boolean; onStop: (id: string) => void; onMine: () => void }) {
  const high = r.tier === "high";
  const st = everyoneStatus(r);
  const meta = [r.module ? niceModule(r.module) : "", ago(r.waitingSince), r.state === "waiting" ? `Expires ${expiresClock(r.expiresAt)} (${timeLeft(r.expiresAt)})` : r.state === "expired" ? `Expired ${expiresClock(r.expiresAt)}` : ""].filter(Boolean).join(" · ");
  const by = raisedByParts(r.ownerName, r.ownerLogin);
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 border-t border-[#EFEBE2] px-5 py-4">
      <div className="flex min-w-0 flex-1 basis-[340px] flex-col gap-2">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className={`rounded-full px-2.5 py-px text-xs font-bold ${high ? "bg-[#FBF1EF] text-[#7A2E24]" : "bg-[#6B5C32]/10 text-[#6B5C32]"}`}>{high ? "HIGH-RISK" : "NORMAL"}</span>
          {by.name ? (
            <span className="text-[13px] font-semibold text-[#2B2723]">
              Raised by {by.name}
              {by.login && <span className="ml-1 font-normal text-[#5A5550]">({by.login})</span>}
            </span>
          ) : (
            <span className="text-[13px] font-semibold text-[#7A5410]">Raised by: not recorded</span>
          )}
          <span className="text-xs text-[#5A5550]">{meta}</span>
        </div>
        <div className="font-semibold leading-snug">{r.title}</div>
        {r.pairs.length > 0 && (
          <div className="flex flex-col gap-0.5 rounded-md bg-[#F7F4EC] px-3 py-2">
            {r.pairs.map((p, i) => (
              <div key={i} className="text-xs text-[#5A5550]">
                {p.doc} · {p.field}: <span className="line-through">{p.before}</span> → <span className="font-semibold text-[#4D4224]">{p.after}</span>
              </div>
            ))}
          </div>
        )}
        {!by.name && <div className="text-xs text-[#5A5550]">The account was not saved with this change (raised before 18 Dec 2026), so it cannot be traced.</div>}
      </div>
      <div className="flex shrink-0 items-center gap-2 pt-0.5">
        <span className={`text-[13px] font-semibold ${st.cls}`}>{r.mine && r.state === "waiting" ? "Waiting for your Approve" : st.text}</span>
        {/* Your own change: approved in Mine (Stop is only for other people's; the server refuses your own). */}
        {r.state === "waiting" && r.mine && (
          <button type="button" className={PRIMARY} onClick={onMine}>
            Approve in Mine
          </button>
        )}
        {r.state === "waiting" && !r.mine && (
          <button type="button" disabled={busy} className={SECONDARY} onClick={() => onStop(r.id)}>
            Stop
          </button>
        )}
      </div>
    </div>
  );
}

export function AiConnectorApprovals({ onCount, admin = false }: { onCount?: (n: number) => void; admin?: boolean }) {
  const { toast } = useToast();
  // "Approve all" / "Reject all" and their counts cover only the person's own changes, never a colleague's (PR C).
  const { rows, waiting: allWaiting, ownWaiting: waiting, busy, bulk, clearBulk, decide, decideAll, repropose } = useAiApprovals();
  const [filter, setFilter] = useState<ApprovalFilter>("waiting");
  // Super Admin only (owner 2026-12-17): Mine | Everyone. The server refuses anyone else.
  const [who, setWho] = useState<"mine" | "all">("mine");
  const everyone = admin && who === "all";
  const ev = useEveryoneApprovals(everyone);
  const everyoneWaiting = (ev.rows ?? []).filter((r) => r.state === "waiting").length;
  const [confirm, setConfirm] = useState<"approve" | "reject" | null>(null);
  // Ticked rows (owner 2026-12-19): only the person's own waiting changes they may approve.
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const ref = useRef<HTMLElement>(null);

  const waitingCount = waiting.length;
  const tabCount = allWaiting.length;
  useEffect(() => {
    onCount?.(tabCount);
  }, [onCount, tabCount]);
  const loaded = rows !== null;
  useEffect(() => {
    if (loaded && window.location.hash === "#ai-approvals") ref.current?.scrollIntoView({ block: "start" });
  }, [loaded]);

  const one = (id: string, what: "approve" | "reject") => {
    clearBulk();
    decide(id, what).then(
      (m) => toast.success(m),
      (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
    );
  };
  const again = (id: string) => {
    clearBulk();
    repropose(id).then(
      (m) => toast.success(m),
      (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
    );
  };
  const selectable = selectableIds(waiting);
  const sel = pruneSelection(picked, selectable);
  const multi = !everyone && filter === "waiting" && selectable.length > 1;
  const some = multi && sel.size > 0;
  // With rows ticked the buttons act on those; with none ticked, on every waiting change (as before).
  const target = some ? waiting.filter((r) => sel.has(r.id)) : waiting;
  const allBox = selectAllState(sel, selectable);
  const all = (what: "approve" | "reject") => {
    setConfirm(null);
    setPicked(new Set());
    decideAll(
      target.map((r) => r.id),
      what,
    ).then(
      (res) => {
        const ok = res.filter((x) => x.ok).length;
        if (ok === res.length) toast.success(what === "approve" ? `${ok} approved` : `${ok} rejected`);
        else toast.error(`${ok} of ${res.length} done — see each row below`);
      },
      (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
    );
  };

  const highCount = target.filter((r) => r.tier === "high").length;
  const targetCount = target.length;
  const shown = (rows ?? []).filter((r) => inFilter(r.state, filter));
  const titleOf = new Map((rows ?? []).map((r) => [r.id, r.title]));
  return (
    <section ref={ref} id="ai-approvals" aria-labelledby="ai-approvals-title" className="scroll-mt-20 overflow-hidden rounded-xl border border-[#E2DDD8] bg-white shadow-sm">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-b border-[#EFEBE2] bg-[#FBF7EC] px-5 py-3.5">
        <div className="min-w-0 flex-1 basis-[360px]">
          <h2 id="ai-approvals-title" className="text-base font-bold">
            AI changes waiting for your approval
            {rows ? ` (${waitingCount})` : ""}
          </h2>
          <span className="text-[13px] text-[#5A5550]">Changes you said yes to in Claude or ChatGPT. Nothing changes until you approve. Expires after 60 min.</span>
        </div>
        {!everyone && waitingCount > 1 && filter === "waiting" && (
          <div className="flex gap-2">
            <button type="button" className={SECONDARY} disabled={busy !== null} onClick={() => setConfirm("reject")}>
              {some ? `Reject selected (${targetCount})` : "Reject all"}
            </button>
            <button type="button" className={PRIMARY} disabled={busy !== null} onClick={() => setConfirm("approve")}>
              {some ? `Approve selected (${targetCount})` : `Approve all (${waitingCount})`}
            </button>
          </div>
        )}
      </div>

      {confirm === "approve" && (
        <div role="alertdialog" aria-label="Confirm approve all" className="mx-5 mt-3.5 flex flex-wrap items-center gap-x-4 gap-y-2.5 rounded-lg border border-[#E9C8C1] bg-[#FBF1EF] px-4 py-3.5">
          <div className="min-w-0 flex-1 basis-[320px] text-[#7A2E24]">{approveAllText(targetCount, highCount)}</div>
          <div className="flex gap-2">
            <button type="button" className={SECONDARY} onClick={() => setConfirm(null)}>
              Cancel
            </button>
            <button type="button" className={DANGER} onClick={() => all("approve")}>
              {some ? `Yes, approve ${targetCount}` : "Yes, approve all"}
            </button>
          </div>
        </div>
      )}
      {confirm === "reject" && (
        <div role="alertdialog" aria-label="Confirm reject all" className="mx-5 mt-3.5 flex flex-wrap items-center gap-x-4 gap-y-2.5 rounded-lg border border-[#E2DDD8] bg-[#F7F5F0] px-4 py-3.5">
          <div className="min-w-0 flex-1 basis-[320px]">{rejectAllText(targetCount, highCount)}</div>
          <div className="flex gap-2">
            <button type="button" className={SECONDARY} onClick={() => setConfirm(null)}>
              Cancel
            </button>
            <button type="button" className={PRIMARY} onClick={() => all("reject")}>
              {some ? `Yes, reject ${targetCount}` : "Yes, reject all"}
            </button>
          </div>
        </div>
      )}

      {bulk && (
        <div role="status" className="mx-5 mt-3.5 rounded-lg border border-[#E2DDD8] bg-[#FAF8F3] px-4 py-3 text-[13px]">
          <div className="mb-1 flex items-center justify-between gap-3 font-semibold">
            <span>
              {bulk.filter((b) => b.ok).length} of {bulk.length} done
            </span>
            <button type="button" className={`text-xs text-[#6B5C32] underline ${FOCUS}`} onClick={clearBulk}>
              Hide
            </button>
          </div>
          <ul className="space-y-0.5">
            {bulk.map((b) => (
              <li key={b.id} className={b.ok ? "text-[#15803D]" : "text-[#B42318]"}>
                {b.ok ? "✓" : "✗"} {titleOf.get(b.id) ?? b.id} — {b.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      <AiDelegationPanel />

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 pt-3.5">
        <div role="group" aria-label="Show" className="flex flex-wrap gap-1.5">
          {APPROVAL_FILTERS.map((f) => {
            const n = ((everyone ? ev.rows : rows) ?? []).filter((r) => inFilter(r.state, f.key)).length;
            return (
              <button
                key={f.key}
                type="button"
                aria-pressed={filter === f.key}
                onClick={() => setFilter(f.key)}
                className={`h-8 rounded-full border px-3 text-[13px] font-semibold ${FOCUS} ${filter === f.key ? "border-[#6B5C32] bg-[#6B5C32] text-white" : "border-[#E2DDD8] bg-white text-[#4D4224] hover:bg-[#FAF8F3]"}`}
              >
                {f.label} ({n})
              </button>
            );
          })}
        </div>
        {admin && (
          <div role="group" aria-label="Whose" className="inline-flex gap-0.5 rounded-lg border border-[#E5E1D6] bg-[#EFEBE2] p-0.5">
            {(
              [
                ["mine", "Mine", waitingCount],
                ["all", "Everyone", everyone ? everyoneWaiting : 0],
              ] as const
            ).map(([k, label, n]) => (
              <button
                key={k}
                type="button"
                aria-pressed={who === k}
                onClick={() => {
                  setWho(k);
                  setConfirm(null);
                }}
                className={`h-7 rounded-md px-3 text-[13px] font-semibold ${FOCUS} ${who === k ? "bg-white text-[#1F1D1A] shadow-sm" : "text-[#5A5550]"}`}
              >
                {label}
                {n > 0 && (
                  <span aria-label={`${n} waiting`} className="ml-1.5 inline-flex min-w-[20px] items-center justify-center rounded-full bg-[#9A3B2E] px-1.5 text-[11px] font-bold text-white">
                    {n}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </div>

      {everyone && (
        <div className="mt-3.5">
          <div className="mx-5 mb-3 rounded-lg bg-[#F7F5F0] px-3 py-2.5 text-[13px]">
            Super Admin view: every person&apos;s AI changes. You can <b>stop</b> a waiting one; only the person (or their stand-in) can approve it.
          </div>
          {!ev.rows && <p className="px-5 py-4 text-sm text-[#6B6B66]">Loading…</p>}
          {ev.rows && ev.rows.filter((r) => inFilter(r.state, filter)).length === 0 && <p className="border-t border-[#EFEBE2] px-5 py-4 text-sm text-[#6B6B66]">Nothing here in the last 7 days.</p>}
          {(ev.rows ?? [])
            .filter((r) => inFilter(r.state, filter))
            .map((r) => (
              <EveryoneRowView
                key={r.id}
                r={r}
                busy={ev.busy !== null}
                onMine={() => {
                  setWho("mine");
                  setFilter("waiting");
                }}
                onStop={(id) =>
                  void ev.stop(id).then(
                    (m) => toast.success(m),
                    (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
                  )
                }
              />
            ))}
        </div>
      )}

      {!everyone && (
        <div className="mt-3.5">
          {!rows && <p className="px-5 py-4 text-sm text-[#6B6B66]">Loading…</p>}
          {rows && shown.length === 0 && filter === "waiting" && (
            <div className="flex items-start gap-3 border-t border-[#EFEBE2] px-5 py-5 text-sm">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#16A34A" strokeWidth="2" strokeLinecap="round" aria-hidden="true" className="mt-0.5 shrink-0">
                <circle cx="12" cy="12" r="9" />
                <path d="M8 12l3 3 5-6" />
              </svg>
              <div>
                <b>All done — nothing waiting for you.</b>{" "}
                <span className="text-[#5A5550]">
                  When you ask Claude or ChatGPT for a high-risk change (cancel, void, money, salary, users and access, or a mass change) and say yes in the chat, it shows up here and in the top bar. Only your own Approve here makes the
                  change.
                </span>
              </div>
            </div>
          )}
          {multi && (
            <label className="flex cursor-pointer items-center gap-3 border-t border-[#EFEBE2] bg-[#FAF8F3] px-5 py-2.5 text-[13px] font-semibold text-[#4D4224]">
              <input
                type="checkbox"
                checked={allBox === "all"}
                ref={(el) => {
                  if (el) el.indeterminate = allBox === "some";
                }}
                disabled={busy !== null}
                onChange={() => {
                  setConfirm(null);
                  setPicked(toggleAll(sel, selectable));
                }}
                className={`h-5 w-5 cursor-pointer accent-[#6B5C32] ${FOCUS}`}
              />
              Select all ({selectable.length})
              {sel.size > 0 && <span className="font-normal text-[#5A5550]">· {sel.size} selected</span>}
            </label>
          )}
          {rows && shown.length === 0 && filter !== "waiting" && <p className="border-t border-[#EFEBE2] px-5 py-4 text-sm text-[#6B6B66]">Nothing here in the last 7 days.</p>}
          {shown.map((r) => (
            <ApprovalRow
              key={r.id}
              r={r}
              busy={busy !== null}
              onDecide={one}
              onRepropose={again}
              selected={sel.has(r.id)}
              onSelect={
                multi && selectable.includes(r.id)
                  ? () => {
                      setConfirm(null);
                      setPicked(toggleOne(sel, r.id));
                    }
                  : undefined
              }
            />
          ))}
        </div>
      )}
    </section>
  );
}
