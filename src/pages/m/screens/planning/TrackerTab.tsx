// ===========================================================================
// Planning v2 — Tracker tab (CHANGES.md §3). Desktop Master Tracker: the same
// production-orders read, the desktop's search fields, department-cell rules and
// Late logic (getOverdueDisplay) — see ../../lib/planning-tracker.ts. Mobile
// additions from the design: the "Late only" chip and the Target End sort. Select
// ticks orders and gives them one due date, as the computer page does.
// ===========================================================================
import { useMemo, useState } from "react";
import { invalidateCachePrefix } from "@/lib/cached-fetch";
import { usePermissions } from "@/lib/use-permission";
import { Calendar, CalendarX, Search, X } from "lucide-react";
import { M, titleCaseStatus } from "../../theme";
import { CHIP_COUNT, CHIP_ROW, CHIP_ROW_CLASS, chip as chipStyle, chipDot } from "../../lib/control-styles";
import { useDebounced } from "../../lib/use-debounced";
import { usePlanningList } from "@/lib/use-planning-list";
import { shortDate } from "../../lib/planning-schedule";
import type { PlanOrder } from "../../lib/planning-capacity";
import { deptLabel, filterTracker, progressOf, segments, targetState, trackerCount, type SegState, type TrackerCategory } from "../../lib/planning-tracker";
import { INPUT, SHADOW_FIELD, sem, type Tone } from "../delivery/ui-tokens";
import { ResponsiveGrid } from "../../components";
import { FormSheet } from "../../components/FormSheet";
import type { FormSpec } from "../../config/form-types";
import { dueDateSpec } from "../../lib/planning-forms";
import { useMobileToast } from "../delivery/ui-hooks";
import { Cell, CardTitleRow, EmptyState, ErrorState, InlineSpinner, NoAccessState, Pill, ProductLine, RailCard, RefChip, RefRow, SectionRow, SelectBar, SkeletonCards, Tick } from "./ui";

const CHIPS: { key: TrackerCategory; label: string; dot?: Tone }[] = [
  { key: "ALL", label: "All" },
  { key: "BEDFRAME", label: "Bedframe", dot: "info" },
  { key: "SOFA", label: "Sofa", dot: "warning" },
  { key: "LATE", label: "Late only", dot: "danger" },
];

const STATUS_TONE: Record<string, Tone> = {
  IN_PROGRESS: "info",
  PENDING: "neutral",
  ON_HOLD: "warning",
  COMPLETED: "success",
  CANCELLED: "danger",
};
const SEG_BG: Record<SegState, string> = {
  none: "var(--pl-seg-none)",
  done: "var(--pl-seg-done)",
  current: "",
  pending: "var(--pl-seg-pending)",
};

export function TrackerTab({
  canRead,
  gridMaxColumns,
  onOpenOrder,
}: {
  /** production-orders:read — the API gate of the list this tab reads. */
  canRead: boolean;
  /** undefined = as many columns as fit (tablet / foldable); 1 on the phone. */
  gridMaxColumns?: number;
  onOpenOrder: (orderId: string) => void;
}) {
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<TrackerCategory>("ALL");
  const dq = useDebounced(q);
  const { orders, loading, error, hasData, refresh } = usePlanningList<PlanOrder>("tracker", canRead);

  const rows = useMemo(() => filterTracker(orders, dq, cat), [orders, dq, cat]);

  const { hasPermission } = usePermissions();
  const canEdit = hasPermission("production-orders", "update");
  const toast = useMobileToast();
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [form, setForm] = useState<FormSpec | null>(null);
  // Only orders still in the list: one that was finished meanwhile drops out.
  const chosen = useMemo(() => (picked ? orders.filter((o) => picked.has(o.id)) : []), [orders, picked]);
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev ?? []);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const link = (label: string, onClick: () => void) => (
    <button type="button" onClick={onClick} style={{ minHeight: 44, margin: "-14px 0", padding: "0 6px", border: "none", background: "none", color: M.taupe, fontFamily: "inherit", fontSize: 12.5, fontWeight: 700, cursor: "pointer" }}>
      {label}
    </button>
  );

  if (!canRead) {
    return (
      <div style={{ padding: "12px 18px 24px" }}>
        <NoAccessState text="The Master Tracker reads production orders, which needs the production orders read permission." />
      </div>
    );
  }

  return (
    <div>
      <div style={{ padding: "12px 18px 0" }}>
        <label style={{ ...INPUT, display: "flex", alignItems: "center", gap: 9, padding: "0 13px", boxShadow: SHADOW_FIELD }}>
          <Search size={18} strokeWidth={1.75} color="var(--dl-icon)" aria-hidden />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search PO, SO, customer, product"
            aria-label="Search master tracker"
            style={{ flex: 1, minWidth: 0, border: "none", outline: "none", background: "transparent", fontSize: 16, fontFamily: "inherit", color: M.raisin, padding: 0 }}
          />
          {q ? (
            <button type="button" onClick={() => setQ("")} aria-label="Clear search" style={{ width: 44, height: 44, flex: "none", marginRight: -12, border: "none", background: "none", padding: 0, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", color: "var(--dl-icon)" }}>
              <X size={16} strokeWidth={2} />
            </button>
          ) : null}
        </label>
      </div>

      <div className={CHIP_ROW_CLASS} style={CHIP_ROW} role="group" aria-label="Tracker filter">
        {CHIPS.map((c) => {
          const on = cat === c.key;
          return (
            <button key={c.key} type="button" aria-pressed={on} onClick={() => setCat(c.key)} style={chipStyle(on)}>
              {c.dot ? <span aria-hidden="true" style={chipDot(sem(c.dot))} /> : null}
              {c.label}
              <span style={CHIP_COUNT}>{trackerCount(orders, dq, c.key)}</span>
            </button>
          );
        })}
      </div>

      <SectionRow left={`${rows.length} PRODUCTION ORDER${rows.length === 1 ? "" : "S"}`} right={
          canEdit && rows.length > 0 ? (
            picked ? (
              <>
                {link("Select all", () => setPicked(new Set(rows.map((o) => o.id))))}
                {link("Cancel", () => setPicked(null))}
              </>
            ) : (
              <>By Target End {link("Select", () => setPicked(new Set()))}</>
            )
          ) : (
            "By Target End"
          )
        }
      />

      <div style={{ padding: "0 18px 24px" }}>
        {loading && !hasData ? (
          <SkeletonCards n={4} h={190} />
        ) : error && !hasData ? (
          <ErrorState title="Could not load the tracker" text="The production orders could not be read." onRetry={refresh} />
        ) : rows.length === 0 ? (
          <EmptyState title={cat === "LATE" && !dq.trim() ? "No late orders" : "No production orders match."} text={cat === "LATE" && !dq.trim() ? "Every open order is on or ahead of its Target End." : undefined} />
        ) : (
          <ResponsiveGrid maxColumns={gridMaxColumns} gap={10}>
            {rows.map((o) => (
              <TrackerCard key={o.id} o={o} picked={picked ? picked.has(o.id) : undefined} onOpen={() => (picked ? toggle(o.id) : onOpenOrder(o.id))} />
            ))}
          </ResponsiveGrid>
        )}
        {loading && hasData ? <InlineSpinner label="Refreshing…" /> : null}
      </div>
      {chosen.length > 0 && !form ? (
        <>
          <div style={{ height: 72 }} />
          <SelectBar
            count={chosen.length}
            onCancel={() => setPicked(null)}
            actions={[
              {
                label: "Set due date",
                onClick: () =>
                  setForm(
                    dueDateSpec(chosen, (text, partly) => {
                      toast.show(text, partly ? "error" : "success");
                      invalidateCachePrefix("/api/production-orders");
                      refresh();
                      setPicked(null);
                    }),
                  ),
              },
            ]}
          />
        </>
      ) : null}
      <FormSheet open={!!form} onClose={() => setForm(null)} spec={form} />
      {toast.node}
    </div>
  );
}

/** `picked` is given while orders are being chosen. */
function TrackerCard({ o, picked, onOpen }: { o: PlanOrder; picked?: boolean; onOpen: () => void }) {
  const tone = STATUS_TONE[o.status] ?? "neutral";
  const segs = segments(o);
  const prog = progressOf(o);
  const t = targetState(o);
  const dueTone: Tone | undefined = t.kind === "late" ? "danger" : t.kind === "left" ? "warning" : undefined;
  const suffix = t.kind === "late" ? ` · ${t.days}d overdue` : t.kind === "left" ? ` · ${t.days}d left` : "";
  const so = o.salesOrderNo || o.companySOId || "";
  const product = o.productName || o.productCode || "—";
  return (
    <RailCard tone={tone} onClick={onOpen} ariaLabel={`${picked === undefined ? "" : picked ? "Selected, " : "Not selected, "}${o.poNo}, ${product}, ${titleCaseStatus(o.status)}`}>
      <CardTitleRow code={o.poNo} chevron={picked === undefined} pill={
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Pill tone={tone} label={titleCaseStatus(o.status)} />
            {picked === undefined ? null : <Tick on={picked} />}
          </span>
        } />
      <ProductLine>{product}</ProductLine>
      <RefRow>
        {so ? <RefChip k="SO" v={so} /> : null}
        {o.customerName ? <RefChip k="Customer" v={o.customerName} /> : null}
      </RefRow>
      <div aria-hidden="true" style={{ display: "grid", gridTemplateColumns: "repeat(10, minmax(0, 1fr))", gap: 3, marginTop: 10 }}>
        {segs.map((s) => (
          <span
            key={s.code}
            style={{ height: 6, borderRadius: 999, background: s.state === "current" ? sem(o.status === "ON_HOLD" ? "warning" : "info") : SEG_BG[s.state] }}
          />
        ))}
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginTop: 6, fontSize: 11.5, color: M.ink, whiteSpace: "nowrap" }}>
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
          Dept <b style={{ color: sem(tone) }}>{deptLabel(o)}</b>
        </span>
        <span style={{ flex: "none", fontVariantNumeric: "tabular-nums" }}>
          {prog.done} of {prog.total} depts
        </span>
      </div>
      <div style={{ display: "flex", alignItems: "flex-end", gap: 8, marginTop: 10 }}>
        <Cell
          grow
          label="TARGET END"
          value={shortDate(o.targetEndDate)}
          suffix={suffix}
          tone={dueTone}
          icon={t.kind === "late" ? <CalendarX size={12} strokeWidth={2} aria-hidden /> : <Calendar size={12} strokeWidth={2} aria-hidden />}
        />
        <div style={{ flex: "none" }}>
          <Cell label="HOOKKA DD" value={o.hookkaExpectedDD ? shortDate(o.hookkaExpectedDD) : "—"} qty align="right" />
        </div>
      </div>
    </RailCard>
  );
}
