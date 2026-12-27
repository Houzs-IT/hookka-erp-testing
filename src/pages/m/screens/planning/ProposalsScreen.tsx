// ===========================================================================
// Planning v2 — Schedule Proposals (CHANGES.md §5). Generate, tick and approve
// or reject here (approving is what updates dept due dates); the saves are the
// computer page's own (src/lib/planning-actions.ts) and need
// production-orders:update. Reads GET /api/planning/proposals?status=… — one status per request, so "All"
// is the three lists together. Needs production-orders:read, like the API.
// ===========================================================================
import { useMemo, useState } from "react";
import { ArrowRight, TriangleAlert } from "lucide-react";
import { invalidateCachePrefix } from "@/lib/cached-fetch";
import { humanizeError } from "@/lib/humanize-error";
import { decidedWords, decideProposals, generatedWords, generateProposals } from "@/lib/planning-actions";
import { usePermissions } from "@/lib/use-permission";
import { M } from "../../theme";
import { CHIP_COUNT, CHIP_ROW, CHIP_ROW_CLASS, chip as chipStyle, chipDot } from "../../lib/control-styles";
import { PROPOSAL_STATUSES, generatedLabel, proposalDeptName, useProposals, type ProposalRow } from "../../lib/planning-data";
import { LANE_LABEL, diffDays, shortDate, laneOf } from "../../lib/planning-schedule";
import { CAP_WARNING, PROPOSAL_PAGE, capState, chipCount, decidedLine, loadedLabel } from "../../lib/planning-proposals";
import { sem, type Tone } from "../delivery/ui-tokens";
import { useConfirmSheet, useMobileToast } from "../delivery/ui-hooks";
import { CardTitleRow, EmptyState, ErrorState, NoAccessState, Pill, ProductLine, RailCard, RefChip, RefRow, SectionRow, SelectBar, SkeletonCards, Tick, WideButton } from "./ui";

export type ProposalFilter = "ALL" | (typeof PROPOSAL_STATUSES)[number];
const CHIPS: { key: ProposalFilter; label: string; dot?: Tone }[] = [
  { key: "ALL", label: "All" },
  { key: "PENDING", label: "Pending", dot: "warning" },
  { key: "APPROVED", label: "Approved", dot: "success" },
  { key: "REJECTED", label: "Rejected", dot: "neutral" },
];
const TONE: Record<string, Tone> = { PENDING: "warning", APPROVED: "success", REJECTED: "neutral" };
const LABEL: Record<string, string> = { PENDING: "Pending", APPROVED: "Approved", REJECTED: "Rejected" };

export function ProposalsScreen({ canRead, filter, onFilter }: { canRead: boolean; filter: ProposalFilter; onFilter: (f: ProposalFilter) => void }) {
  const { rows, loading, error, refresh } = useProposals(canRead);
  const shown = useMemo(() => rows.filter((p) => filter === "ALL" || p.status === filter), [rows, filter]);
  const cap = useMemo(() => capState(rows, filter), [rows, filter]);
  const count = (k: ProposalFilter) => {
    const n = rows.filter((p) => k === "ALL" || p.status === k).length;
    return chipCount(n, k === "ALL" ? cap.cappedStatuses.length > 0 : cap.cappedStatuses.includes(k));
  };
  const latest = rows.reduce((m, p) => (p.generatedAt > m ? p.generatedAt : m), "");
  // Cards drawn so far; resets when the status chip changes. Drawing more never loads more.
  const [page, setPage] = useState({ filter, n: PROPOSAL_PAGE });
  const limit = page.filter === filter ? page.n : PROPOSAL_PAGE;

  const { hasPermission } = usePermissions();
  const canDecide = hasPermission("production-orders", "update");
  const toast = useMobileToast();
  const ask = useConfirmSheet();
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const pending = useMemo(() => shown.filter((p) => p.status === "PENDING"), [shown]);
  // Only what is still pending: another person may have decided a ticked one.
  const chosen = useMemo(() => pending.filter((p) => picked.has(p.id)).map((p) => p.id), [pending, picked]);
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    try {
      toast.show(await work(), "success");
      setPicked(new Set());
    } catch (err) {
      toast.show(humanizeError(err), "error");
    } finally {
      // Also after a failure: the groups before it were saved.
      invalidateCachePrefix("/api/planning/proposals");
      invalidateCachePrefix("/api/production-orders");
      refresh();
      setBusy(false);
    }
  };
  const decide = async (action: "approve" | "reject") => {
    const n = chosen.length;
    const what = `${n.toLocaleString("en-US")} proposal${n === 1 ? "" : "s"}`;
    const ok = await ask.confirm({
      title: action === "approve" ? `Approve ${what}?` : `Reject ${what}?`,
      lines: [action === "approve" ? { icon: "warning", text: "The job cards get the proposed due dates." } : { icon: "info", text: "The due dates stay as they are." }],
      confirmLabel: action === "approve" ? "Approve" : "Reject",
    });
    if (ok) await run(async () => decidedWords(action, await decideProposals(action, chosen), n));
  };

  if (!canRead) {
    return (
      <div style={{ padding: "2px 18px 24px" }}>
        <NoAccessState text="Schedule proposals need the production orders read permission." />
      </div>
    );
  }
  return (
    <div style={{ paddingBottom: 24 }}>
      <div style={{ margin: "2px 18px 0" }}>
        <p style={{ margin: "0 0 10px", fontSize: 12.5, lineHeight: 1.45, color: M.ink }}>A proposed due date for every waiting job card that has none, is late or is off the plan. Nothing changes until you approve.</p>
        {canDecide ? (
          <div style={{ display: "flex", gap: 10 }}>
            <WideButton label={busy ? "Working…" : "Generate"} disabled={busy} onClick={() => void run(async () => generatedWords(await generateProposals()))} />
            {pending.length > 0 ? (
              <WideButton
                label={chosen.length === pending.length ? "Clear all" : `Select all ${pending.length.toLocaleString("en-US")}`}
                disabled={busy}
                onClick={() => setPicked(chosen.length === pending.length ? new Set() : new Set(pending.map((p) => p.id)))}
              />
            ) : null}
          </div>
        ) : null}
      </div>
      <div className={CHIP_ROW_CLASS} style={CHIP_ROW} role="group" aria-label="Proposal status">
        {CHIPS.map((c) => {
          const on = filter === c.key;
          return (
            <button key={c.key} type="button" aria-pressed={on} onClick={() => onFilter(c.key)} style={chipStyle(on)}>
              {c.dot ? <span aria-hidden="true" style={chipDot(sem(c.dot))} /> : null}
              {c.label}
              <span style={CHIP_COUNT}>{count(c.key)}</span>
            </button>
          );
        })}
      </div>
      {cap.showWarning ? (
        <div role="alert" style={{ display: "flex", gap: 10, alignItems: "flex-start", margin: "10px 18px 0", padding: "11px 13px", borderRadius: 14, background: "var(--pl-note)", boxShadow: `inset 3px 0 0 ${sem("warning")}` }}>
          <span style={{ display: "flex", marginTop: 1 }}>
            <TriangleAlert size={15} strokeWidth={2} color={sem("warning")} aria-hidden />
          </span>
          <span style={{ fontSize: 12.5, lineHeight: 1.45, color: M.ink }}>{CAP_WARNING}</span>
        </div>
      ) : null}
      <SectionRow
        left={cap.showWarning ? loadedLabel(shown.length).toUpperCase() : `${shown.length} PROPOSAL${shown.length === 1 ? "" : "S"}`}
        right={cap.showWarning ? generatedLabel(latest).replace("Generated", "Newest loaded") : generatedLabel(latest)}
      />
      <div style={{ padding: "0 18px" }}>
        {loading && rows.length === 0 ? (
          <SkeletonCards n={3} h={200} />
        ) : error && rows.length === 0 ? (
          <ErrorState title="Could not load proposals" text={error} onRetry={refresh} />
        ) : shown.length === 0 ? (
          <EmptyState title={filter === "PENDING" ? "No pending proposals" : "No proposals in this status."} />
        ) : (
          <div style={{ display: "grid", gap: 10 }}>
            {shown.slice(0, limit).map((p) => (
              <ProposalCard key={p.id} p={p} picked={canDecide && p.status === "PENDING" ? picked.has(p.id) : undefined} onPick={() => toggle(p.id)} />
            ))}
            {shown.length > limit ? (
              <button type="button" onClick={() => setPage({ filter, n: limit + PROPOSAL_PAGE })} style={{ width: "100%", height: 44, border: "none", background: "none", color: M.taupe, fontFamily: "inherit", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
                Show more ({shown.length - limit} of the {shown.length.toLocaleString("en-US")} loaded)
              </button>
            ) : null}
          </div>
        )}
      </div>
      {chosen.length > 0 && !busy ? (
        <>
          <div style={{ height: 72 }} />
          <SelectBar
            count={chosen.length}
            onCancel={() => setPicked(new Set())}
            actions={[
              { label: "Reject", plain: true, onClick: () => void decide("reject") },
              { label: "Approve", onClick: () => void decide("approve") },
            ]}
          />
        </>
      ) : null}
      {ask.node}
      {toast.node}
    </div>
  );
}

/** `picked` is given on a card that can be ticked. */
function ProposalCard({ p, picked, onPick }: { p: ProposalRow; picked?: boolean; onPick: () => void }) {
  const tone = TONE[p.status] ?? "neutral";
  const shift = p.currentDue ? diffDays(p.proposedDue.slice(0, 10), p.currentDue.slice(0, 10)) : null;
  const shiftText = shift === null ? "" : shift > 0 ? ` · +${shift}d` : shift < 0 ? ` · ${shift}d` : "";
  const lane = laneOf(p.lane);
  const decided = decidedLine(p, (iso) => {
    // The timestamp is UTC; the day shown is the Malaysia day.
    const t = new Date(iso).getTime();
    return shortDate(Number.isNaN(t) ? iso : new Date(t + 8 * 3600e3).toISOString());
  });
  return (
    <RailCard tone={tone} onClick={picked === undefined ? undefined : onPick} ariaLabel={picked === undefined ? undefined : `${picked ? "Selected" : "Not selected"}, ${p.soRef || "no order"}, ${proposalDeptName(p.dept)}`}>
      <CardTitleRow
        code={p.soRef || "—"}
        pill={
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Pill tone={tone} label={LABEL[p.status] ?? p.status} />
            {picked === undefined ? null : <Tick on={picked} />}
          </span>
        }
        chevron={false}
      />
      <ProductLine>{proposalDeptName(p.dept)}</ProductLine>
      <RefRow>
        {lane ? <RefChip k="Lane" v={LANE_LABEL[lane]} /> : null}
        {p.fabric ? <RefChip k="Fabric" v={p.fabric} /> : null}
      </RefRow>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10, padding: "9px 11px", borderRadius: 12, background: M.paper }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.5, color: M.taupe }}>CURRENT DUE</div>
          <div style={{ fontSize: 13, fontWeight: 700, color: M.ink, marginTop: 2, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>{p.currentDue ? shortDate(p.currentDue) : "unscheduled"}</div>
        </div>
        <ArrowRight size={16} strokeWidth={2} color="var(--dl-icon)" aria-hidden />
        <div style={{ flex: 1, minWidth: 0, textAlign: "right" }}>
          <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.5, color: M.taupe }}>PROPOSED DUE</div>
          <div style={{ fontSize: 13, fontWeight: 700, color: M.raisin, marginTop: 2, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
            {shortDate(p.proposedDue)}
            <span style={{ color: sem(shift !== null && shift > 0 ? "warning" : "info") }}>{shiftText}</span>
          </div>
        </div>
      </div>
      {p.reason ? <div style={{ fontSize: 12.5, lineHeight: 1.45, color: "var(--dl-body)", marginTop: 9 }}>{p.reason}</div> : null}
      {decided ? <div style={{ fontSize: 12, color: M.ink, marginTop: 8 }}>{decided}</div> : null}
    </RailCard>
  );
}

