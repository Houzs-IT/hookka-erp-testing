// ===========================================================================
// Planning v2 — Lead Times (CHANGES.md §4). Edit the days (from today or from a
// later date), the auto-schedule switch, Recalculate and deleting one change;
// the saves are the computer page's own (src/lib/planning-actions.ts). Reads
// GET /api/production-leadtimes + /history; the history API stores only the new
// value of a row and no actor, so "from → to" is derived (see
// ../../lib/planning-leadtimes.ts) and nobody is named.
// ===========================================================================
import { useMemo, useState } from "react";
import { CalendarClock, Trash2 } from "lucide-react";
import { invalidateCachePrefix } from "@/lib/cached-fetch";
import { humanizeError } from "@/lib/humanize-error";
import { autoScheduleQuestion, deleteLeadTimeChange, RECALC_QUESTION, recalcDueDates, setAutoSchedule } from "@/lib/planning-actions";
import { usePermissions } from "@/lib/use-permission";
import { FormSheet } from "../../components/FormSheet";
import type { FormSpec } from "../../config/form-types";
import { M } from "../../theme";
import { segmentTrack, segmentButton } from "../../lib/control-styles";
import { useLeadTimes } from "../../lib/planning-data";
import { buildLeadView, HOOKKA_DD_LABEL } from "../../lib/planning-leadtimes";
import { leadTimesSpec } from "../../lib/planning-forms";
import { longDate } from "../../lib/planning-schedule";
import { DL, SHADOW_CARD, SHADOW_SECTION } from "../delivery/ui-tokens";
import { useConfirmSheet, useMobileToast } from "../delivery/ui-hooks";
import { DashLabel, ErrorState, Panel, Pill, SkeletonCards, EmptyState, WideButton } from "./ui";

const HISTORY_PAGE = 30;

export function LeadTimesScreen() {
  const [cat, setCat] = useState<"BEDFRAME" | "SOFA">("BEDFRAME");
  const [limit, setLimit] = useState(HISTORY_PAGE);
  const { lead, history, loading, error, historyError, refresh } = useLeadTimes();
  const view = useMemo(() => buildLeadView(lead, history, cat), [lead, history, cat]);
  const { hasPermission } = usePermissions();
  const canEdit = !!lead && hasPermission("production-leadtimes", "update");
  const canRecalc = !!lead && hasPermission("production-leadtimes", "create");
  const toast = useMobileToast();
  const ask = useConfirmSheet();
  const [form, setForm] = useState<FormSpec | null>(null);
  const [busy, setBusy] = useState(false);

  // The address of the reads here and of the computer page's (one server list, two names).
  const reread = () => {
    invalidateCachePrefix("/api/production-leadtimes");
    invalidateCachePrefix("/api/production/leadtimes");
    refresh();
  };
  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    try {
      toast.show(await work(), "success");
      reread();
    } catch (err) {
      toast.show(humanizeError(err), "error");
    } finally {
      setBusy(false);
    }
  };
  const flipAuto = async () => {
    const next = !view.autoSchedule;
    const q = autoScheduleQuestion(next);
    if (!(await ask.confirm({ title: q.title, lines: [{ icon: "info", text: q.message }], confirmLabel: q.confirmLabel }))) return;
    await run(async () => {
      await setAutoSchedule(next);
      return next ? "Auto-schedule is on" : "Auto-schedule is off";
    });
  };
  const recalc = async () => {
    if (!(await ask.confirm({ title: RECALC_QUESTION.title, lines: [{ icon: "warning", text: RECALC_QUESTION.message.replace("\n\n", " ") }], confirmLabel: "Recalculate" }))) return;
    await run(async () => {
      const done = await recalcDueDates();
      invalidateCachePrefix("/api/production-orders");
      return done;
    });
  };
  const remove = async (id: string, title: string, from: string) => {
    if (!(await ask.confirm({ title: "Delete this change?", lines: [{ icon: "warning", text: `${title}, from ${longDate(from)}` }], confirmLabel: "Delete" }))) return;
    await run(async () => {
      await deleteLeadTimeChange(id);
      return "Deleted";
    });
  };
  const bin = (ev: { id: string; title: string; from: string }) =>
    canEdit ? (
      <button type="button" disabled={busy} onClick={() => void remove(ev.id, ev.title, ev.from)} aria-label={`Delete ${ev.title}, ${longDate(ev.from)}`} style={{ width: 44, height: 44, flex: "none", margin: "-10px -12px -10px 0", border: "none", background: "none", padding: 0, display: "flex", alignItems: "center", justifyContent: "center", color: M.taupe, cursor: "pointer" }}>
        <Trash2 size={16} strokeWidth={1.9} />
      </button>
    ) : null;

  return (
    <div style={{ padding: "2px 18px 24px" }}>
      <FormSheet open={!!form} onClose={() => setForm(null)} spec={form} onSaved={() => { reread(); toast.show("Lead times saved", "success"); }} />
      {ask.node}
      {toast.node}

      {loading && !lead ? (
        <div style={{ marginTop: 12 }}>
          <SkeletonCards n={2} h={220} />
        </div>
      ) : error && !lead ? (
        <div style={{ marginTop: 12 }}>
          <ErrorState title="Could not load lead times" onRetry={refresh} />
        </div>
      ) : (
        <>
          <div style={{ marginTop: 12 }}>
            <div role="group" aria-label="Category" className="m-hit-seg" style={{ ...segmentTrack(2), height: 44, borderRadius: 12 }}>
              {(["BEDFRAME", "SOFA"] as const).map((c) => (
                <button key={c} type="button" aria-pressed={cat === c} onClick={() => setCat(c)} style={{ ...segmentButton(cat === c), borderRadius: 9 }}>
                  {c === "SOFA" ? "Sofa" : "Bedframe"}
                </button>
              ))}
            </div>
          </div>

          <Panel ariaLabel="Department lead days" style={{ marginTop: 12, padding: 16 }}>
            <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 12 }}>
              <div style={{ minWidth: 0 }}>
                <DashLabel>LONGEST LEAD</DashLabel>
                <div style={{ display: "flex", alignItems: "baseline", gap: 5, marginTop: 8 }}>
                  <span style={{ fontSize: 27, lineHeight: 1.1, fontWeight: 700, letterSpacing: -0.6, color: M.raisin, fontVariantNumeric: "tabular-nums" }}>{view.longest}</span>
                  <span style={{ fontSize: 14, fontWeight: 600, color: M.ink }}>{view.longest === 1 ? "calendar day" : "calendar days"}</span>
                </div>
              </div>
              <Pill tone={view.autoSchedule ? "success" : "neutral"} label={view.autoSchedule ? "Auto-schedule on" : "Auto-schedule off"} dot={false} />
            </div>
            <div style={{ marginTop: 8, fontSize: 12, lineHeight: 1.45, color: M.ink }}>
              Departments run in parallel, so the days are not added up. Each is counted in calendar days back from the Hookka Expected DD.
            </div>
            <div style={{ marginTop: 10, fontSize: 12, lineHeight: 1.45, color: M.ink }}>
              {view.autoSchedule
                ? "Auto-schedule is on: confirming a sales order uses these days to set each job card’s due date."
                : "Auto-schedule is off: confirming a sales order does not set job-card due dates from these days."}
            </div>
            <div style={{ marginTop: 10, boxShadow: `inset 0 1px 0 ${DL.track}` }}>
              {view.rows.map((r, i) => (
                <div key={r.code} style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 44, boxShadow: i ? `inset 0 1px 0 ${DL.track}` : "none" }}>
                  <span style={{ width: 22, height: 22, flex: "none", borderRadius: 7, background: "var(--pl-chip)", color: M.taupe, fontSize: 11, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", fontVariantNumeric: "tabular-nums" }}>{r.n}</span>
                  <span style={{ flex: 1, minWidth: 0, fontSize: 13.5, color: M.raisin, fontWeight: 600 }}>{r.dept}</span>
                  <span style={{ flex: "none", fontSize: 14, fontWeight: 700, color: M.raisin, fontVariantNumeric: "tabular-nums" }}>{dayText(r.days)}</span>
                </div>
              ))}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 6, padding: "11px 12px", borderRadius: 12, background: "var(--pl-cell-qty)" }}>
              <CalendarClock size={16} strokeWidth={1.9} color={M.taupe} aria-hidden />
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "block", fontSize: 13, fontWeight: 700, color: M.raisin }}>{HOOKKA_DD_LABEL}</span>
                <span style={{ display: "block", fontSize: 11.5, color: M.ink, marginTop: 1 }}>Offset from the customer DD. Other departments are offsets from the Hookka Expected DD.</span>
              </span>
              <span style={{ flex: "none", fontSize: 14, fontWeight: 700, color: M.raisin, fontVariantNumeric: "tabular-nums" }}>{view.buffer} day{view.buffer === 1 ? "" : "s"}</span>
            </div>
          </Panel>

          {canEdit ? (
            <div style={{ display: "flex", gap: 10, marginTop: 10 }}>
              <WideButton label="Edit lead times" disabled={busy} onClick={() => setForm(leadTimesSpec(view, cat))} />
              <WideButton label={view.autoSchedule ? "Turn auto-schedule off" : "Turn auto-schedule on"} disabled={busy} onClick={() => void flipAuto()} />
            </div>
          ) : null}
          {canRecalc && view.autoSchedule ? (
            <div style={{ marginTop: 10 }}>
              <WideButton label="Recalculate existing orders" disabled={busy} onClick={() => void recalc()} />
            </div>
          ) : null}

          {view.pending.length > 0 ? (
            <>
              <Heading>SCHEDULED CHANGES</Heading>
              <div style={{ display: "grid", gap: 10 }}>
                {view.pending.map((h) => (
                  <div key={h.id} style={{ position: "relative", overflow: "hidden", background: M.card, borderRadius: 16, padding: "13px 14px 12px 17px", boxShadow: SHADOW_CARD }}>
                    <span aria-hidden="true" style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 4, background: "var(--dl-sem-warning)" }} />
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: 700, color: M.raisin }}>{h.title}</span>
                      <Pill tone="warning" label={`From ${longDate(h.from)}`} dot={false} />
                      {bin(h)}
                    </div>
                    <div style={{ fontSize: 13, fontWeight: 700, color: M.raisin, marginTop: 6, fontVariantNumeric: "tabular-nums" }}>{h.change}</div>
                    {h.notes ? <div style={{ fontSize: 12, color: M.ink, marginTop: 4, lineHeight: 1.45 }}>{h.notes}</div> : null}
                  </div>
                ))}
              </div>
            </>
          ) : null}

          <Heading>HISTORY</Heading>
          {historyError && !history ? (
            <ErrorState title="Could not load the history" onRetry={refresh} />
          ) : view.history.length === 0 ? (
            <EmptyState title="No changes recorded" text="Lead-time changes will appear here." />
          ) : (
            <div style={{ background: M.card, borderRadius: 18, padding: "14px 15px 2px", boxShadow: SHADOW_SECTION }}>
              <ol style={{ listStyle: "none", margin: 0, padding: 0 }}>
                {view.history.slice(0, limit).map((ev, i, a) => (
                  <li key={ev.id} style={{ position: "relative", display: "flex", gap: 12, paddingBottom: 16 }}>
                    <span aria-hidden="true" style={{ position: "absolute", left: 6, top: 16, bottom: 0, width: 2, background: i === a.length - 1 ? "transparent" : DL.line }} />
                    <span aria-hidden="true" style={{ position: "relative", width: 14, height: 14, flex: "none", boxSizing: "border-box", borderRadius: "50%", marginTop: 3, background: M.card, border: `3px solid ${DL.icon}` }} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 700, color: M.raisin }}>{ev.title}</div>
                      <div style={{ fontSize: 12.5, color: DL.body, marginTop: 3, fontVariantNumeric: "tabular-nums" }}>{ev.change}</div>
                      {ev.notes ? <div style={{ fontSize: 12.5, lineHeight: 1.45, color: M.ink, marginTop: 3 }}>{ev.notes}</div> : null}
                      <div style={{ fontSize: 12, color: M.ink, marginTop: 4 }}>{longDate(ev.from)}</div>
                    </div>
                    {bin(ev)}
                  </li>
                ))}
              </ol>
              {view.history.length > limit ? (
                <button type="button" onClick={() => setLimit((n) => n + HISTORY_PAGE)} style={{ width: "100%", height: 44, margin: "0 0 8px", border: "none", background: "none", color: M.taupe, fontFamily: "inherit", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
                  Show more ({view.history.length - limit})
                </button>
              ) : null}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function dayText(n: number): string {
  return n === 0 ? "Same day" : `${n} day${n === 1 ? "" : "s"}`;
}

function Heading({ children }: { children: string }) {
  return <div style={{ padding: "20px 4px 8px", fontSize: 11, fontWeight: 700, letterSpacing: 1, color: M.taupe }}>{children}</div>;
}
