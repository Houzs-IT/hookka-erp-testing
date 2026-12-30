// AiApprovalsPast — the rest of /m/ai-approvals: what was decided in the last 7 days (Done / Rejected / Expired) and,
// for a Super Admin, everyone's changes with Stop, one or several. Same calls and wording as the computer's Approvals tab, so a phone
// needs no second version of it (owner 2026-12-27).
import { useState } from "react";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { useToast } from "@/components/ui/toast";
import { stoppableIds } from "@/lib/ai-approval-select";
import { humanizeError } from "@/lib/humanize-error";
import { expiresClock, inFilter, niceModule, raisedByParts, timeLeft, type ApprovalFilter } from "@/lib/ai-approvals";
import { PAGE, ago, doneLabel, hasBefore, headlinePair, niceField, niceValue, pairDoc, shownPairs } from "@/lib/ai-approval-view";
import { AiConnectorBulkPreview } from "@/pages/settings/AiConnectorBulkPreview";
import { everyoneStatus, useEveryoneApprovals } from "@/pages/settings/useEveryoneApprovals";
import { usePicks } from "@/pages/settings/ai-pick";
import type { Approval } from "@/pages/settings/useAiApprovals";
import { PickAll, PickFrame, PickRoom, RowTick, SelectButton } from "../components/PhonePick";
import { M } from "../theme";
import { ErrorCard } from "./procurement/parts";

type Pair = { doc: string; field: string; before: string; after: string };
const SMALL = { fontSize: 12, color: M.ink } as const;
const LINK = { alignSelf: "flex-start", minHeight: 40, padding: 0, border: 0, background: "transparent", color: "#6B5C32", fontFamily: "inherit", fontSize: 13, fontWeight: 600 } as const;
const QUIET = { height: 40, padding: "0 16px", borderRadius: 8, border: "1px solid #D9D4C7", background: "#fff", color: M.raisin, fontFamily: "inherit", fontSize: 14, fontWeight: 600 } as const;

function Change({ p, title, short }: { p: Pair; title: string; short?: boolean }) {
  return (
    <div style={{ ...SMALL, wordBreak: "break-word" }}>
      {[short ? "" : pairDoc(p.doc, title), niceField(p.field)].filter(Boolean).join(" · ")}:{" "}
      {hasBefore(p.before) && (
        <>
          <span style={{ textDecoration: "line-through" }}>{niceValue(p.before, !!short, p.field)}</span> →{" "}
        </>
      )}
      <b style={{ color: "#4D4224" }}>{niceValue(p.after, !!short, p.field)}</b>
    </div>
  );
}

type Card = { id: string; title: string; high: boolean; status: { text: string; cls: string }; who?: string; meta: string; pairs: Pair[]; result?: string; bulkRows?: number; bulk?: Approval; onRepropose?: () => void; action?: { label: string; run: () => void; busy: boolean }; tick?: { on: boolean; press: () => void; busy: boolean } };

function PastCard({ c }: { c: Card }) {
  const [open, setOpen] = useState(false);
  const first = headlinePair(c.pairs);
  const more = c.pairs.length > 1 || !!c.bulkRows || !!c.result;
  return (
    <div style={{ background: c.tick?.on ? "#FBF7EC" : M.card, border: `1px solid ${M.border}`, borderRadius: 10, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 4 }}>
      {c.who ? <div style={{ ...SMALL, fontWeight: 600 }}>{c.who}</div> : null}
      <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
        {c.tick && <RowTick name={c.title} checked={c.tick.on} busy={c.tick.busy} onSelect={c.tick.press} />}
        <div style={{ minWidth: 0, fontSize: 14, fontWeight: 600, color: M.raisin, lineHeight: 1.35, wordBreak: "break-word" }}>
          {c.high && <span style={{ marginRight: 6, padding: "0 6px", borderRadius: 4, fontSize: 11, fontWeight: 700, background: "#FBF1EF", color: "#7A2E24" }}>HIGH</span>}
          {c.title}
        </div>
      </div>
      <div className={c.status.cls} style={{ fontSize: 12, fontWeight: 600 }}>{c.status.text}</div>
      {first && !open ? <Change p={first} title={c.title} short /> : null}
      {open && (
        <>
          <div style={SMALL}>{c.meta}</div>
          {c.bulkRows ? <AiConnectorBulkPreview title={c.title} rows={c.bulkRows} pairs={c.pairs} results={c.bulk?.rowResults} running={c.bulk?.state === "running"} progress={c.bulk?.state === "running" || c.bulk?.state === "interrupted" ? c.bulk.bulkProgress : undefined} onRepropose={c.onRepropose} /> : c.pairs.map((p, i) => <Change key={i} p={p} title={c.title} />)}
          {c.result ? <div style={{ ...SMALL, wordBreak: "break-word" }}>{c.result}</div> : null}
        </>
      )}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        {more || c.meta ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} style={LINK}>
            {open ? "Less" : "More"}
          </button>
        ) : <span />}
        {c.action ? (
          <button type="button" disabled={c.action.busy} onClick={c.action.run} style={QUIET}>
            {c.action.label}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Cards({ cards, empty }: { cards: Card[]; empty: string }) {
  const [limit, setLimit] = useState(PAGE);
  if (!cards.length) return <div style={{ background: M.card, border: `1px solid ${M.border}`, borderRadius: 12, padding: 16, fontSize: 14, color: M.ink }}>{empty}</div>;
  return (
    <>
      {cards.slice(0, limit).map((c) => <PastCard key={c.id} c={c} />)}
      {cards.length > limit && (
        <button type="button" onClick={() => setLimit((n) => n + PAGE)} style={{ ...QUIET, height: 44 }}>
          Show {Math.min(PAGE, cards.length - limit)} more ({cards.length - limit} not shown)
        </button>
      )}
    </>
  );
}

/** The person's own changes under Done / Rejected / Expired. */
export function PastApprovals({ rows, filter, onRepropose }: { rows: Approval[]; filter: ApprovalFilter; onRepropose: (id: string) => void }) {
  return (
    <Cards
      empty="Nothing here in the last 7 days."
      cards={rows.filter((r) => inFilter(r.state, filter)).map((r) => ({
        id: r.id, title: r.title, high: r.tier === "high", status: doneLabel(r), bulkRows: r.bulkRows, bulk: r, onRepropose: r.reproposable ? () => onRepropose(r.id) : undefined, result: r.result,
        meta: [r.module ? niceModule(r.module) : "", ago(r.waitingSince)].filter(Boolean).join(" · "),
        pairs: r.plain ? r.plain.changes.map((c) => ({ doc: "", field: c.label, before: c.before, after: c.after })) : shownPairs(r.pairs ?? []),
      }))}
    />
  );
}

/** Super Admin: every person's changes. Stop is for other people's; the server refuses anyone else. */
export function EveryoneApprovals({ filter }: { filter: ApprovalFilter }) {
  const { toast } = useToast();
  const { confirm } = useConfirm();
  const ev = useEveryoneApprovals(true);
  const picksOf = usePicks(true);
  if (ev.failed) return <ErrorCard text="The approvals could not be loaded. Check your connection and try again." onRetry={() => void ev.load()} />;
  if (!ev.rows) return <div role="status" style={{ fontSize: 14, color: M.ink }}>Loading…</div>;
  const shown = ev.rows.filter((r) => inFilter(r.state, filter));
  const pick = picksOf("stop", stoppableIds(shown));
  const n = pick.picked.size;
  const stopTicked = async () => {
    const lines = shown.filter((r) => pick.picked.has(r.id)).map((r) => `${r.ownerName || "Not recorded"}: ${r.title}`);
    const message = (
      <>
        <ul className="mb-2 max-h-[40vh] list-disc overflow-auto pl-5">{lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
        Nothing is changed. Each person is told.
      </>
    );
    if (!(await confirm({ title: `Stop ${n} change${n === 1 ? "" : "s"}?`, message, confirmLabel: `Yes, stop ${n}`, cancelLabel: "Cancel", danger: true }))) return;
    const o = await ev.stopMany([...pick.picked]);
    for (const m of [...new Set(o.errors)].slice(0, 3)) toast.error(m);
    if (o.done) toast.success(`${o.done} stopped. Nothing was changed.`);
    if (!o.errors.length) pick.select(false);
  };
  return (
    <>
      {pick.offer && (
        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <SelectButton pick={pick} />
        </div>
      )}
      {pick.on && (
        <PickFrame>
          <PickAll pick={pick} busy={ev.busy !== null} />
          {n > 0 && (
            <button type="button" disabled={ev.busy !== null} onClick={() => void stopTicked()} style={{ ...QUIET, height: 44, borderRadius: 10 }}>
              Stop {n}
            </button>
          )}
        </PickFrame>
      )}
      <Cards
        empty="Nothing here in the last 7 days."
        cards={shown.map((r) => {
          const by = raisedByParts(r.ownerName, r.ownerLogin);
          const waiting = r.state === "waiting";
          return {
            id: r.id, title: r.title, high: r.tier === "high", status: everyoneStatus(r), who: by.name || "Not recorded", result: r.result, pairs: shownPairs(r.pairs),
            meta: [r.module ? niceModule(r.module) : "", ago(r.waitingSince), waiting ? `Expires ${expiresClock(r.expiresAt)} (${timeLeft(r.expiresAt)})` : ""].filter(Boolean).join(" · "),
            action: waiting && !r.mine ? {
              label: ev.busy === r.id ? "Stopping…" : "Stop", busy: ev.busy !== null,
              run: () => void ev.stop(r.id).then((m) => toast.success(m), (e: unknown) => toast.error(humanizeError(e))),
            } : undefined,
            tick: pick.on && pick.shown.includes(r.id) ? { on: pick.picked.has(r.id), press: () => pick.toggle(r.id), busy: ev.busy !== null } : undefined,
          };
        })}
      />
      {pick.on && <PickRoom />}
    </>
  );
}
