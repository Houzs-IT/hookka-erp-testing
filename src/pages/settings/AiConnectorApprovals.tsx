// ---------------------------------------------------------------------------
// AiConnectorApprovals.tsx — the Approvals tab of Settings › AI Connector
// (owner 2026-12-15 / redesign 2026-12-16, Main.dc.html). A change an AI app
// prepared and the person said yes to in chat is not done until the person
// presses Approve here, in their own Hookka session. Every signed-in person
// sees only their own (anchor #ai-approvals: the link confirm_action gives the
// AI and the top-bar badge open this tab).
//
// One line per change (owner 2026-12-19, fits hundreds): tick box, HIGH tag,
// title, the first before -> after, time left, Reject / Approve. A click on
// the line opens the rest (all changes, notes, who asked, exactly what runs).
// 50 lines at a time ("Show more"), a module filter when 2+ modules, and
// "Approve all (n)" / "Reject all" (or "... selected") behind an inline
// confirm; the server decides them one by one (claim, stale re-read, run,
// audit) and the box lists only the ones that did not go through.
// Filter: Waiting (default) / Done / Rejected / Expired.
// ---------------------------------------------------------------------------
import { humanizeError } from "@/lib/humanize-error";
import { blockedWords } from "@/lib/error-words";
import { useEffect, useRef, useState } from "react";
import { useToast } from "@/components/ui/toast";
import { APPROVAL_FILTERS, approveAllText, expiresClock, inFilter, niceModule, rejectAllText, raisedByParts, requestedByText, timeLeft, type ApprovalFilter } from "@/lib/ai-approvals";
import { useAiApprovals, type Approval } from "./useAiApprovals";
import { AiDelegationPanel } from "./AiDelegationPanel";
import { forOwnerTag } from "@/lib/ai-delegation";
import { LoadFailed } from "@/components/load-failed";
import { everyoneStatus, useEveryoneApprovals, type EveryoneRow } from "./useEveryoneApprovals";
import { AiConnectorBulkPreview } from "./AiConnectorBulkPreview";
import { retryableIds, selectableIds, stoppableIds } from "@/lib/ai-approval-select";
import { usePicks, type Pick } from "./ai-pick";
import { PickAllLine, PickBar, PickBox, type Ask, type PickAction } from "./AiPickParts";
import { PAGE, ago, doneLabel, moduleCounts, niceField, noteLine, pairDoc, hasBefore, headlinePair, niceValue, shownPairs } from "@/lib/ai-approval-view";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32] focus-visible:ring-offset-1";
const BTN = `inline-flex h-10 items-center justify-center whitespace-nowrap rounded-lg px-4 text-sm font-semibold disabled:opacity-50 ${FOCUS}`;
const SECONDARY = `${BTN} border border-[#D9D4C7] bg-white text-[#1F1D1A] hover:bg-[#FAF8F3]`;
const PRIMARY = `${BTN} bg-[#6B5C32] text-white hover:bg-[#574A27]`;
const DANGER = `${BTN} bg-[#9A3B2E] text-white hover:bg-[#82301F]`;
// Row buttons: small, so hundreds of one-line rows fit.
const BTN_SM = `inline-flex h-7 items-center justify-center whitespace-nowrap rounded-md px-2.5 text-xs font-semibold disabled:opacity-50 ${FOCUS}`;
const SECONDARY_SM = `${BTN_SM} border border-[#D9D4C7] bg-white text-[#1F1D1A] hover:bg-[#FAF8F3]`;
const PRIMARY_SM = `${BTN_SM} bg-[#6B5C32] text-white hover:bg-[#574A27]`;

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
          <div className="font-semibold text-[#7A2E24]">When it is completed, Hookka also:</div>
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

/** Why an approved change was not saved, on the list itself: "not saved" alone sent the owner asking (27 Dec 2026). */
function WhyNotSaved({ r }: { r: { state: string; result?: string } }) {
  return r.state === "failed" && r.result ? <p className="px-4 pb-1.5 pl-10 text-xs text-[#7A2E24]">{r.result}</p> : null;
}

/** One before -> after line; the document is left out when the title already names it (no repeats). */
function PairLine({ p, title }: { p: { doc: string; field: string; before: string; after: string }; title: string }) {
  const doc = pairDoc(p.doc, title);
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
      <span className="text-[#5A5550]">
        {doc ? `${doc} · ` : ""}
        {niceField(p.field)}
      </span>
      {hasBefore(p.before) ? (
        <>
          <span className="rounded-md bg-[#F7F5F0] px-2 py-0.5 text-[#5A5550] line-through">{niceValue(p.before, false, p.field)}</span>
          <span aria-hidden="true" className="text-[#8A8580]">
            →
          </span>
          <span className="sr-only">changes to</span>
        </>
      ) : (
        <span className="text-[11px] font-bold uppercase text-[#8A8580]">new</span>
      )}
      <span className="rounded-md bg-[#6B5C32]/10 px-2 py-0.5 font-semibold text-[#4D4224]">{niceValue(p.after, false, p.field)}</span>
    </div>
  );
}

/**
 * One line per change (owner 2026-12-19: "排版要能fit到几百line ... 不要那么复杂"):
 * tick box, HIGH tag, title, the first before -> after, time left, Reject /
 * Approve. Click the line to open everything else (all changes, notes, who
 * asked, exactly what runs). Nothing is shown twice.
 */
export function ApprovalRow({ r, busy, mine = false, onDecide, onRepropose, onContinue, onRetry, selected, onSelect }: { r: Approval; busy: boolean; mine?: boolean; onDecide: (id: string, what: "approve" | "reject") => void; onRepropose?: (id: string) => void; onContinue?: (id: string) => void; onRetry?: (id: string) => void; selected?: boolean; onSelect?: () => void }) {
  const [open, setOpen] = useState(false);
  const high = r.tier === "high";
  const waitingRow = r.state === "waiting";
  const pairs = r.plain ? r.plain.changes.map((c) => ({ doc: "", field: c.label, before: c.before, after: c.after })) : shownPairs(r.pairs ?? []);
  const bulkRows = r.bulkRows ?? 0;
  const first = headlinePair(pairs);
  const by = requestedByText(r.requestedBy);
  const fullLines = !r.plain && !pairs.length && !bulkRows ? r.lines : [];
  return (
    <div className={`border-t border-[#EFEBE2] ${waitingRow ? "" : "opacity-70"} ${selected ? "bg-[#FBF7EC]" : ""}`}>
      <div className="flex items-center gap-2.5 px-4 py-1.5">
        {onSelect ? <input type="checkbox" checked={!!selected} disabled={busy} onChange={onSelect} aria-label={`Select: ${r.title}`} className={`h-4 w-4 shrink-0 cursor-pointer accent-[#6B5C32] ${FOCUS}`} /> : null}
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className={`flex min-w-0 flex-1 items-center gap-2 text-left ${FOCUS}`}>
          <span aria-hidden="true" className={`shrink-0 text-[10px] text-[#8A8580] transition-transform ${open ? "rotate-90" : ""}`}>
            ▶
          </span>
          {high && <span className="shrink-0 rounded bg-[#FBF1EF] px-1.5 text-[11px] font-bold text-[#7A2E24]">HIGH</span>}
          {r.forOwner && <span className="shrink-0 rounded bg-[#2563EB]/10 px-1.5 text-[11px] font-bold text-[#1E40AF]">{forOwnerTag(r.forOwner.name)}</span>}
          <span className="line-clamp-2 min-w-0 text-[13px] font-semibold md:line-clamp-1" title={r.title}>
            {r.title}
          </span>
          {first && (
            <span className="ml-auto hidden max-w-[45%] shrink-0 truncate whitespace-nowrap text-xs text-[#5A5550] md:inline-block">
              {hasBefore(first.before) ? (
                <>
                  <span className="line-through">{niceValue(first.before, true, first.field)}</span> →{" "}
                </>
              ) : (
                `${niceField(first.field)}: `
              )}
              <b className="text-[#4D4224]">{niceValue(first.after, true, first.field)}</b>
              {pairs.length > 1 ? ` +${pairs.length - 1} more` : ""}
            </span>
          )}
          {!first && bulkRows > 0 && <span className="ml-auto hidden shrink-0 whitespace-nowrap text-xs text-[#5A5550] md:inline">{bulkRows} rows</span>}
        </button>
        {waitingRow ? (
          <>
            <span className="hidden shrink-0 whitespace-nowrap text-right text-xs text-[#5A5550] sm:inline" title={`Expires ${expiresClock(r.expiresAt)}`}>
              {timeLeft(r.expiresAt)}
            </span>
            <button type="button" disabled={busy} className={SECONDARY_SM} onClick={() => onDecide(r.id, "reject")}>
              Reject
            </button>
            <button type="button" disabled={busy || !!r.blocked} className={PRIMARY_SM} onClick={() => onDecide(r.id, "approve")}>
              {mine ? "Approving…" : "Approve"}
            </button>
          </>
        ) : (
          <>
            <span className={`shrink-0 whitespace-nowrap text-xs font-semibold ${doneLabel(r).cls}`}>{doneLabel(r).text}</span>
            {r.reproposable && onContinue && (
              <button type="button" disabled={busy} className={PRIMARY_SM} onClick={() => onContinue(r.id)}>
                Continue
              </button>
            )}
            {r.retryable && onRetry && (
              <button type="button" disabled={busy} className={SECONDARY_SM} onClick={() => onRetry(r.id)}>
                Retry
              </button>
            )}
          </>
        )}
      </div>
      <WhyNotSaved r={r} />
      {waitingRow && r.blocked && (
        <p className="px-4 pb-1.5 pl-10 text-xs text-[#B42318]">
          You can't approve this: you do not have {blockedWords(r.blocked)}. It waits for {r.forOwner?.name ?? "the person"}.
        </p>
      )}
      {open && (
        <div className="flex flex-col gap-1.5 bg-[#FCFBF8] px-4 pb-3 pl-10 pt-1 text-[13px] text-[#3D3B36]">
          <div className="text-xs text-[#5A5550]">{[r.module ? niceModule(r.module) : "", ago(r.waitingSince), waitingRow ? `Expires ${expiresClock(r.expiresAt)}` : r.state === "expired" ? `Expired ${expiresClock(r.expiresAt)}` : "", by].filter(Boolean).join(" · ")}</div>
          {bulkRows > 0 && <AiConnectorBulkPreview title={r.title} rows={bulkRows} pairs={pairs} results={r.rowResults} running={r.state === "running"} progress={r.state === "running" || r.state === "interrupted" ? r.bulkProgress : undefined} onRepropose={r.reproposable && onRepropose && !busy ? () => onRepropose(r.id) : undefined} onContinue={r.reproposable && onContinue && !busy ? () => onContinue(r.id) : undefined} />}
          {r.plain && <PlainChange plain={r.plain} />}
          {!r.plain && !bulkRows && pairs.map((p, i) => <PairLine key={i} p={p} title={r.title} />)}
          {fullLines.map((l, i) => (
            <p key={i}>{l}</p>
          ))}
          {!r.plain && r.notes.length > 0 && <p className="text-[#55534E]">{noteLine(r.notes, pairs.length > 0)}</p>}
          {r.result && r.state !== "failed" && <p className="text-[#55534E]">{r.result}</p>}
          {waitingRow && (r.sent?.length ?? 0) > 0 && (
            <details className="text-xs text-[#6B5C32]">
              <summary className={`w-fit cursor-pointer ${FOCUS}`}>Everything that is sent</summary>
              {r.sent!.map((s, i) => (
                <p key={i} className="mt-1 whitespace-pre-wrap break-words text-[#3D3B36]">{s}</p>
              ))}
            </details>
          )}
          {/* Super Admin only: the server sends the raw calls to nobody else. */}
          {waitingRow && (r.requests?.length ?? 0) > 0 && (
            <details className="text-xs text-[#6B5C32]">
              <summary className={`w-fit cursor-pointer ${FOCUS}`}>Technical details</summary>
              {r.requests!.map((q, i) => (
                <pre key={i} className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-md bg-[#F7F5F0] p-2 font-mono text-[11px] text-[#3D3B36]">
                  {`${q.method} ${q.path}\n${JSON.stringify(q.body, null, 2)}`}
                </pre>
              ))}
            </details>
          )}
        </div>
      )}
    </div>
  );
}

/** One line of the Super Admin "Everyone" view: who raised it, title, first before -> after, status, Stop. Click to open the rest. */
function EveryoneRowView({ r, busy, pick, onStop, onMine }: { r: EveryoneRow; busy: boolean; pick: Pick; onStop: (id: string) => void; onMine: () => void }) {
  const [open, setOpen] = useState(false);
  const st = everyoneStatus(r);
  const by = raisedByParts(r.ownerName, r.ownerLogin);
  const pairs = shownPairs(r.pairs);
  const first = headlinePair(pairs);
  return (
    <div className="border-t border-[#EFEBE2]">
      <div className="flex items-center gap-2.5 px-4 py-1.5">
        <PickBox pick={pick} id={r.id} name={r.title} busy={busy} />
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className={`flex min-w-0 flex-1 items-center gap-2 text-left ${FOCUS}`}>
          <span aria-hidden="true" className={`shrink-0 text-[10px] text-[#8A8580] transition-transform ${open ? "rotate-90" : ""}`}>
            ▶
          </span>
          {r.tier === "high" && <span className="shrink-0 rounded bg-[#FBF1EF] px-1.5 text-[11px] font-bold text-[#7A2E24]">HIGH</span>}
          <span className={`w-32 shrink-0 truncate text-xs font-semibold ${by.name ? "text-[#2B2723]" : "text-[#7A5410]"}`} title={by.name ? `Raised by ${by.name}${by.login ? ` (${by.login})` : ""}` : "Raised by: not recorded"}>
            {by.name || "Not recorded"}
          </span>
          <span className="line-clamp-2 min-w-0 text-[13px] font-semibold md:line-clamp-1" title={r.title}>
            {r.title}
          </span>
          {first && (
            <span className="ml-auto hidden max-w-[45%] shrink-0 truncate whitespace-nowrap text-xs text-[#5A5550] md:inline-block">
              {hasBefore(first.before) ? (
                <>
                  <span className="line-through">{niceValue(first.before, true, first.field)}</span> →{" "}
                </>
              ) : (
                `${niceField(first.field)}: `
              )}
              <b className="text-[#4D4224]">{niceValue(first.after, true, first.field)}</b>
              {pairs.length > 1 ? ` +${pairs.length - 1} more` : ""}
            </span>
          )}
        </button>
        <span className={`shrink-0 whitespace-nowrap text-xs font-semibold ${st.cls}`}>{r.mine && r.state === "waiting" ? timeLeft(r.expiresAt) : st.text}</span>
        {/* Your own change: approved in Mine (Stop is only for other people's; the server refuses your own). */}
        {r.state === "waiting" && r.mine && (
          <button type="button" className={PRIMARY_SM} onClick={onMine}>
            Approve in Mine
          </button>
        )}
        {r.state === "waiting" && !r.mine && (
          <button type="button" disabled={busy} className={SECONDARY_SM} onClick={() => onStop(r.id)}>
            Stop
          </button>
        )}
      </div>
      <WhyNotSaved r={r} />
      {open && (
        <div className="flex flex-col gap-1.5 bg-[#FCFBF8] px-4 pb-3 pl-10 pt-1 text-[13px] text-[#3D3B36]">
          <div className="text-xs text-[#5A5550]">
            {[by.name ? `Raised by ${by.name}${by.login ? ` (${by.login})` : ""}` : "Raised by: not recorded", r.module ? niceModule(r.module) : "", ago(r.waitingSince), r.state === "waiting" ? `Expires ${expiresClock(r.expiresAt)}` : r.state === "expired" ? `Expired ${expiresClock(r.expiresAt)}` : ""].filter(Boolean).join(" · ")}
          </div>
          {pairs.map((p, i) => (
            <PairLine key={i} p={p} title={r.title} />
          ))}
          {!by.name && <div className="text-xs text-[#5A5550]">The account was not saved with this change (raised before 18 Dec 2026), so it cannot be traced.</div>}
        </div>
      )}
    </div>
  );
}

export function AiConnectorApprovals({ onCount, admin = false }: { onCount?: (n: number) => void; admin?: boolean }) {
  const { toast } = useToast();
  // "Approve all" / "Reject all" and their counts cover only the person's own changes, never a colleague's (PR C).
  const { rows, failed, waiting: allWaiting, ownWaiting: waiting, busy, working, bulk, clearBulk, load, decide, decideAll, repropose, resume, retry } = useAiApprovals();
  const [filter, setFilter] = useState<ApprovalFilter>("waiting");
  // Super Admin only (owner 2026-12-17): Mine | Everyone. The server refuses anyone else.
  const [who, setWho] = useState<"mine" | "all">("mine");
  const everyone = admin && who === "all";
  const ev = useEveryoneApprovals(everyone);
  const everyoneWaiting = (ev.rows ?? []).filter((r) => r.state === "waiting").length;
  const [confirm, setConfirm] = useState<"approve" | "reject" | null>(null);
  const picksOf = usePicks();
  // Hundreds of rows (owner 2026-12-19): narrow to one module, and show PAGE lines at a time.
  const [mod, setMod] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const inMod = (r: { module: string }) => !mod || r.module === mod;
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
      (e: unknown) => toast.error(humanizeError(e)),
    );
  };
  const again = (id: string) => {
    clearBulk();
    repropose(id).then(
      (m) => toast.success(m),
      (e: unknown) => toast.error(humanizeError(e)),
    );
  };
  const goOn = (id: string) => {
    clearBulk();
    resume(id).then(
      (m) => toast.success(m),
      (e: unknown) => toast.error(humanizeError(e)),
    );
  };
  // Retry makes a new waiting change, so the list moves to Waiting where it is approved.
  const sendAgain = (ids: string[]) => {
    clearBulk();
    void retry(ids).then((o) => {
      for (const m of [...new Set(o.errors)].slice(0, 3)) toast.error(m);
      if (!o.done) return;
      toast.success(o.message);
      setFilter("waiting");
      setMod("");
      reset();
    });
  };
  const modWaiting = waiting.filter(inMod);
  const shown = (rows ?? []).filter((r) => inFilter(r.state, filter) && inMod(r));
  const evShown = (ev.rows ?? []).filter((r) => inFilter(r.state, filter) && inMod(r));
  // Ticked rows: the person's own waiting changes they may approve (owner 2026-12-19); under Done and Expired the
  // ones Retry can prepare again; in Everyone other people's waiting ones, to stop (owner 27 Dec 2026).
  const deciding = !everyone && filter === "waiting";
  const ticks = everyone ? picksOf("stop", stoppableIds(evShown)) : deciding ? picksOf("decide", selectableIds(modWaiting)) : picksOf("retry", retryableIds(shown));
  const pick: Pick = {
    ...ticks,
    toggle: (id) => {
      setConfirm(null);
      ticks.toggle(id);
    },
    toggleAll: () => {
      setConfirm(null);
      ticks.toggleAll();
    },
  };
  const sel = pick.picked;
  const some = deciding && sel.size > 0;
  // With rows ticked the buttons act on those; with none ticked, on every waiting change (as before).
  const target = some ? modWaiting.filter((r) => sel.has(r.id)) : modWaiting;
  const all = (what: "approve" | "reject") => {
    setConfirm(null);
    pick.clear();
    decideAll(
      target.map((r) => r.id),
      what,
    ).then(
      (res) => {
        const ok = res.filter((x) => x.ok).length;
        if (ok === res.length) toast.success(what === "approve" ? `${ok} approved` : `${ok} rejected`);
        else toast.error(`${ok} of ${res.length} done — see each row below`);
      },
      (e: unknown) => toast.error(humanizeError(e)),
    );
  };

  const highCount = target.filter((r) => r.tier === "high").length;
  const targetCount = target.length;
  const inView = ((everyone ? ev.rows : rows) ?? []).filter((r) => inFilter(r.state, filter));
  const modules = moduleCounts(inView);
  const retryIds = everyone || filter === "waiting" ? [] : shown.filter((r) => r.retryable).map((r) => r.id);
  const listed = everyone ? evShown.length : shown.length;
  const reset = () => {
    setConfirm(null);
    setLimit(PAGE);
  };
  /** "Approve 3 changes at once? 2 of them ..." as the heading and the words of the question. */
  const asked = (text: string, yes: string, danger = false): Ask => {
    const cut = text.indexOf("?") + 1;
    return { title: text.slice(0, cut), notes: [text.slice(cut).trim()], yes, danger };
  };
  const now = (fn: () => void) => async () => {
    fn();
    return true;
  };
  const plural = `${sel.size} change${sel.size === 1 ? "" : "s"}`;
  const pickActions: PickAction[] = everyone
    ? [
        {
          label: "Stop",
          ask: () => ({ title: `Stop ${plural}?`, lines: evShown.filter((r) => sel.has(r.id)).map((r) => `${r.ownerName || "Not recorded"}: ${r.title}`), notes: ["Nothing is changed. Each person is told."], yes: `Yes, stop ${sel.size}`, danger: true }),
          run: async () => {
            const o = await ev.stopMany([...sel]);
            for (const m of [...new Set(o.errors)].slice(0, 3)) toast.error(m);
            if (o.done) toast.success(`${o.done} stopped. Nothing was changed.`);
            return o.errors.length === 0;
          },
        },
      ]
    : deciding
      ? [
          { label: "Reject", ask: () => asked(rejectAllText(targetCount, highCount), `Yes, reject ${targetCount}`), run: now(() => all("reject")) },
          { label: "Approve", ask: () => asked(approveAllText(targetCount, highCount), `Yes, approve ${targetCount}`, highCount > 0), run: now(() => all("approve")) },
        ]
      : [
          {
            label: "Retry",
            ask: () => ({ title: `Retry ${plural}?`, lines: shown.filter((r) => sel.has(r.id)).map((r) => r.title), notes: ["Each one is checked again and waits for your Approve. Nothing changes yet."], yes: `Yes, retry ${sel.size}` }),
            run: now(() => sendAgain([...sel])),
          },
        ];
  const titleOf = new Map((rows ?? []).map((r) => [r.id, r.title]));
  return (
    <section ref={ref} id="ai-approvals" aria-labelledby="ai-approvals-title" className="scroll-mt-20 overflow-hidden rounded-xl border border-[#E2DDD8] bg-white shadow-sm">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-b border-[#EFEBE2] bg-[#FBF7EC] px-5 py-3.5">
        <div className="min-w-0 flex-1 basis-[360px]">
          <h2 id="ai-approvals-title" className="text-base font-bold">
            AI changes waiting for your approval
            {rows ? ` (${waitingCount})` : ""}
          </h2>
          <span className="text-[13px] text-[#5A5550]">Changes you said yes to in Claude or ChatGPT. Nothing changes until you approve. Expires after 3 hours.</span>
        </div>
        {!everyone && modWaiting.length > 1 && filter === "waiting" && (
          <div className="flex gap-2">
            <button type="button" className={SECONDARY} disabled={busy !== null} onClick={() => setConfirm("reject")}>
              {some ? `Reject selected (${targetCount})` : "Reject all"}
            </button>
            <button type="button" className={PRIMARY} disabled={busy !== null} onClick={() => setConfirm("approve")}>
              {some ? `Approve selected (${targetCount})` : `Approve all (${targetCount})`}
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
          {/* Only the ones that did not go through are listed; the rest are counted above. */}
          <ul className="max-h-60 space-y-0.5 overflow-auto">
            {bulk
              .filter((b) => !b.ok)
              .map((b) => (
                <li key={b.id} className="text-[#B42318]">
                  ✗ {titleOf.get(b.id) ?? b.id} — {b.message}
                </li>
              ))}
          </ul>
        </div>
      )}

      {working && (
        <div role="status" aria-live="polite" className="sticky top-0 z-10 mx-5 mt-3.5 flex items-center gap-2.5 rounded-lg border border-[#E9D9A6] bg-[#FFF8E1] px-4 py-2.5 text-[13px] font-semibold text-[#7A5410]">
          <span aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-[#C9A227] border-t-transparent" />
          {working}
        </div>
      )}

      <PickBar pick={pick} noun="change" busy={busy !== null || ev.busy !== null} actions={pickActions} />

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
                onClick={() => {
                  setFilter(f.key);
                  setMod("");
                  reset();
                }}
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
                  setMod("");
                  reset();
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

      {modules.length > 1 && (
        <div role="group" aria-label="Module" className="flex flex-wrap gap-1.5 px-5 pt-2">
          {[{ module: "", n: inView.length }, ...modules].map((m) => (
            <button
              key={m.module || "all"}
              type="button"
              aria-pressed={mod === m.module}
              onClick={() => {
                setMod(m.module);
                reset();
              }}
              className={`h-7 rounded-md border px-2.5 text-xs font-semibold ${FOCUS} ${mod === m.module ? "border-[#6B5C32] bg-[#6B5C32]/10 text-[#4D4224]" : "border-[#E2DDD8] bg-white text-[#5A5550] hover:bg-[#FAF8F3]"}`}
            >
              {m.module ? niceModule(m.module) : "All"} ({m.n})
            </button>
          ))}
        </div>
      )}

      {everyone && (
        <div className="mt-3.5">
          <div className="mx-5 mb-3 rounded-lg bg-[#F7F5F0] px-3 py-2.5 text-[13px]">
            Super Admin view: every person&apos;s AI changes. You can <b>stop</b> a waiting one; only the person (or their stand-in) can approve it.
          </div>
          {ev.failed && <div className="px-5 py-4"><LoadFailed onRetry={() => void ev.load()} /></div>}
          {!ev.rows && !ev.failed && <p className="px-5 py-4 text-sm text-[#6B6B66]">Loading…</p>}
          {ev.rows && !ev.failed && ev.rows.filter((r) => inFilter(r.state, filter)).length === 0 && <p className="border-t border-[#EFEBE2] px-5 py-4 text-sm text-[#6B6B66]">Nothing here in the last 7 days.</p>}
          <PickAllLine pick={pick} busy={ev.busy !== null} />
          {evShown
            .slice(0, limit)
            .map((r) => (
              <EveryoneRowView
                key={r.id}
                r={r}
                busy={ev.busy !== null}
                pick={pick}
                onMine={() => {
                  setWho("mine");
                  setFilter("waiting");
                }}
                onStop={(id) =>
                  void ev.stop(id).then(
                    (m) => toast.success(m),
                    (e: unknown) => toast.error(humanizeError(e)),
                  )
                }
              />
            ))}
        </div>
      )}

      {!everyone && (
        <div className="mt-3.5">
          {failed && <div className="px-5 py-4"><LoadFailed what="Your approvals" onRetry={() => void load()} /></div>}
          {!rows && !failed && <p className="px-5 py-4 text-sm text-[#6B6B66]">Loading…</p>}
          {rows && !failed && shown.length === 0 && filter === "waiting" && (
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
          <PickAllLine pick={pick} busy={busy !== null} />
          {retryIds.length > 1 && (
            <div className="flex flex-wrap items-center gap-3 border-t border-[#EFEBE2] bg-[#FAF8F3] px-4 py-1.5 text-xs text-[#5A5550]">
              <button type="button" disabled={busy !== null} className={SECONDARY_SM} onClick={() => sendAgain(retryIds)}>
                Retry all ({retryIds.length})
              </button>
              Each one is checked again and waits for your Approve. Nothing changes yet.
            </div>
          )}
          {rows && !failed && shown.length === 0 && filter !== "waiting" && <p className="border-t border-[#EFEBE2] px-5 py-4 text-sm text-[#6B6B66]">Nothing here in the last 7 days.</p>}
          {shown.slice(0, limit).map((r) => (
            <ApprovalRow
              key={r.id}
              r={r}
              busy={busy !== null}
              mine={busy === r.id}
              onDecide={one}
              onRepropose={again}
              onContinue={goOn}
              onRetry={(id) => sendAgain([id])}
              selected={sel.has(r.id)}
              onSelect={pick.on && pick.shown.includes(r.id) ? () => pick.toggle(r.id) : undefined}
            />
          ))}
        </div>
      )}

      {listed > limit && (
        <div className="border-t border-[#EFEBE2] px-5 py-2.5 text-center">
          <button type="button" className={SECONDARY_SM} onClick={() => setLimit((n) => n + PAGE)}>
            Show {Math.min(PAGE, listed - limit)} more ({listed - limit} not shown)
          </button>
        </div>
      )}
    </section>
  );
}
