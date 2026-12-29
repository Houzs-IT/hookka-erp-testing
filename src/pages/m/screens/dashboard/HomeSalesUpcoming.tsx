// Home Sales · "Upcoming due orders" card (Phase 6, owner-approved layout 2026-12-03). Phone port of the desktop
// UpcomingDueOrdersCard (HK-0180): the SAME feed (/api/dashboard/prototype → sales.upcomingDue, shared cache with the Home),
// the same grouping and totals (server: summarizeUpcomingDue). Orders with sets still to dispatch whose customer delivery
// date is today or in the next 20 days (21-day window, owner 2026-12-03), one group per date. Only Today is open by default; each date shows its first 5
// orders with "Show all". A tap opens the Sales Order (needs sales-orders:read, else the row is plain text).
import { useState, type CSSProperties, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { CalendarClock, ChevronRight } from "lucide-react";
import { useCachedJson } from "@/lib/cached-fetch";
import { usePermissions } from "@/lib/use-permission";
import { categorySetsLabel, filterUpcomingByProduction, upcomingSetsByCategory } from "@/api/lib/customer-overdue-sets";
import type { ProductionFilter, UpcomingDueDate, UpcomingDueOrder, UpcomingDueSummary } from "@/api/lib/customer-overdue-sets";
import { fmtN } from "../../../dashboards/dashboard-shared-lib";
import { orderStages } from "../../../dashboards/ops-floor-lib";
import { M } from "../../theme";
import { SALES_FEED_URL } from "@/lib/dashboard-feed-urls";
import { useDeptColors } from "./dept-colors";
import { G, GPanel } from "./sales-glass";
import { TNUM } from "./home-style";
import { FILTER_LABEL, upcomingDateLabel } from "./home-lib";
import { StageChips } from "./HomeSalesOverdue";

type Feed = {
  availability?: { overdueSets?: { live: boolean; reason?: string } };
  sales?: { upcomingDue?: UpcomingDueSummary | null };
};

const ORDERS_SHOWN = 5;
const ellipsis: CSSProperties = { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" };

function Msg({ text, alert }: { text: string; alert?: boolean }) {
  return <div role={alert ? "alert" : "status"} style={{ padding: "18px 8px", textAlign: "center", fontSize: 13, color: M.ink, lineHeight: 1.45 }}>{text}</div>;
}

function OrderRow({ o, first, colorOf, onOpen }: { o: UpcomingDueOrder; first: boolean; colorOf: (c: string) => string; onOpen: (() => void) | null }) {
  const po = o.customerPo ? (/^PO/i.test(o.customerPo) ? o.customerPo : `PO ${o.customerPo}`) : null;
  const sub = [o.customerName, po, o.customerState].filter(Boolean).join(" · ");
  const inner = (
    <>
      <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ flex: 1, minWidth: 0, fontSize: 13.5, fontWeight: 700, color: M.taupe, fontFamily: "ui-monospace,SFMono-Regular,Menlo,monospace", letterSpacing: -0.2, ...ellipsis }}>{o.soNo ?? "(no number)"}</span>
        <span style={{ fontSize: 12, color: M.ink, whiteSpace: "nowrap", ...TNUM }}><b style={{ color: M.raisin }}>{fmtN(o.remainingSets)}</b> of {fmtN(o.orderedSets)} sets</span>
        {onOpen ? <span style={{ display: "flex", color: M.gold }}><ChevronRight size={15} strokeWidth={2} aria-hidden="true" /></span> : null}
      </span>
      <span style={{ display: "block", marginTop: 4, fontSize: 11.5, color: M.muted, ...ellipsis }}>{sub}</span>
      <span style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 5, marginTop: 8 }}>
        <StageChips stages={orderStages(o.stages)} colorOf={colorOf} />
      </span>
    </>
  );
  const box: CSSProperties = { width: "100%", display: "block", boxSizing: "border-box", padding: "11px 12px", border: "none", borderTop: first ? "none" : `1px solid ${G.rule}`, background: "none", fontFamily: "inherit", textAlign: "left", WebkitTapHighlightColor: "transparent" };
  return onOpen
    ? <button type="button" onClick={onOpen} aria-label={`Open ${o.soNo ?? "sales order"}, ${o.customerName}, ${o.remainingSets} of ${o.orderedSets} sets`} style={{ ...box, cursor: "pointer" }}>{inner}</button>
    : <div style={box}>{inner}</div>;
}

function DateGroup({ group, asOf, categorySets, open, onToggle, colorOf, onOpenOrder }: {
  group: UpcomingDueDate; asOf: string; categorySets: string | null; open: boolean; onToggle: () => void; colorOf: (c: string) => string; onOpenOrder: ((soId: string) => void) | null;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? group.orders : group.orders.slice(0, ORDERS_SHOWN);
  return (
    <div style={{ borderTop: `1px solid ${G.rule}` }}>
      <button type="button" onClick={onToggle} aria-expanded={open} style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, minHeight: 48, padding: "8px 12px", border: "none", background: "none", fontFamily: "inherit", textAlign: "left", cursor: "pointer", WebkitTapHighlightColor: "transparent" }}>
        <span style={{ display: "flex", transform: open ? "rotate(90deg)" : "none", transition: "transform .18s ease", color: M.muted }}><ChevronRight size={14} strokeWidth={2.2} aria-hidden="true" /></span>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: "block", fontSize: 13.5, fontWeight: 700, color: M.raisin, ...ellipsis }}>{upcomingDateLabel(group.date, asOf)}</span>
          {categorySets ? <span style={{ display: "block", marginTop: 2, fontSize: 11.5, fontWeight: 600, color: M.taupe, ...ellipsis, ...TNUM }}>{categorySets}</span> : null}
        </span>
        <span style={{ fontSize: 11.5, color: M.ink, whiteSpace: "nowrap", ...TNUM }}>{fmtN(group.totalOrders)} {group.totalOrders === 1 ? "order" : "orders"}</span>
        <span style={{ fontSize: 15, fontWeight: 800, color: M.gold, whiteSpace: "nowrap", ...TNUM }}>{fmtN(group.totalSets)}<span style={{ fontSize: 11, fontWeight: 600, color: M.ink }}> sets</span></span>
      </button>
      {open ? (
        <div role="list" aria-label={`Orders due ${group.date}`}>
          {shown.map((o, i) => (
            <div role="listitem" key={o.soId}>
              <OrderRow o={o} first={i === 0} colorOf={colorOf} onOpen={onOpenOrder ? () => onOpenOrder(o.soId) : null} />
            </div>
          ))}
          {group.orders.length > ORDERS_SHOWN ? (
            <button type="button" onClick={() => setAll(!all)} style={{ width: "100%", height: 44, border: "none", borderTop: `1px solid ${G.rule}`, background: "none", fontFamily: "inherit", fontSize: 13, fontWeight: 700, color: M.taupe, cursor: "pointer" }}>
              {all ? "Show fewer" : `Show all ${fmtN(group.orders.length)} orders`}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function UpcomingDueCard({ enabled, filter }: {
  enabled: boolean;
  /** Follows the production chip of the overdue card above (owner 2026-12-03, as desktop). */
  filter: ProductionFilter;
}) {
  // HK-0212: built from the overdue rows, so it changes when a DO is dispatched; ask again while the feed is stale.
  const { data, loading, error } = useCachedJson<Feed>(enabled ? SALES_FEED_URL : null, 300, { retryStale: true });
  const navigate = useNavigate();
  const { hasPermission } = usePermissions();
  const colorOf = useDeptColors(enabled);
  // Today is open by default; a date the user toggles is remembered (true = open, false = closed).
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  if (!enabled) return null;
  const all = data?.sales?.upcomingDue ?? null;
  const summary = all ? filterUpcomingByProduction(all, filter) : null;
  const filterLabel = filter === "all" ? null : FILTER_LABEL[filter];
  const categorySets = summary ? upcomingSetsByCategory(summary) : null;
  const totalCategorySets = categorySetsLabel(categorySets?.total);
  const canOpen = hasPermission("sales-orders", "read");
  const failed = data?.availability?.overdueSets?.live === false || (!data && !!error);

  let body: ReactNode;
  if (summary) {
    body = summary.dates.length === 0
      ? <Msg text={filterLabel
        ? `No orders due in the next ${summary.days} days are ${filterLabel.toLowerCase()}.`
        : `No orders with sets left to dispatch are due in the next ${summary.days} days.`} />
      : (
        <GPanel pad={0} style={{ borderRadius: 14, overflow: "hidden" }}>
          {summary.dates.map((g, i) => (
            <div key={g.date} style={i === 0 ? { marginTop: -1 } : undefined}>
              <DateGroup
                group={g} asOf={summary.asOf} colorOf={colorOf} categorySets={categorySetsLabel(categorySets?.byDate.get(g.date))}
                open={toggled[g.date] ?? g.date === summary.asOf}
                onToggle={() => setToggled((t) => ({ ...t, [g.date]: !(t[g.date] ?? g.date === summary.asOf) }))}
                onOpenOrder={canOpen ? (soId) => navigate(`/m/sales/${encodeURIComponent(soId)}`) : null}
              />
            </div>
          ))}
        </GPanel>
      );
  } else if (loading && !data) {
    body = <Msg text="Loading upcoming due orders…" />;
  } else if (failed) {
    body = <Msg alert text={`Upcoming due orders could not be loaded${data?.availability?.overdueSets?.reason ?? error ? ` (${data?.availability?.overdueSets?.reason ?? error})` : ""}. This is not a zero.`} />;
  } else {
    body = <Msg text="Upcoming due orders are not available for your role." />;
  }

  return (
    <section id="sales-upcoming-due" aria-label="Upcoming due orders" style={{ ...G.card, scrollMarginTop: 70 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, paddingBottom: 12, borderBottom: `1px solid ${G.rule}`, marginBottom: 12 }}>
        <span aria-hidden="true" style={{ width: 36, height: 36, flex: "none", borderRadius: 11, background: "linear-gradient(145deg,#A08C5B,#6B5C32)", display: "flex", alignItems: "center", justifyContent: "center", color: "#fff" }}>
          <CalendarClock size={16} strokeWidth={2} />
        </span>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: "block", fontSize: 15, fontWeight: 700, color: M.raisin, letterSpacing: -0.2 }}>Upcoming due orders</span>
          <span style={{ display: "block", fontSize: 12, color: M.ink, marginTop: 2, ...TNUM }}>
            {summary ? `${fmtN(summary.totalSets)} sets · next ${summary.days} days${filterLabel ? ` · ${filterLabel}` : ""}` : "Sets still to dispatch · next 21 days"}
            {totalCategorySets ? <span style={{ display: "block", marginTop: 2, fontWeight: 600, color: M.taupe }}>{totalCategorySets} (sofa: 1 order = 1 set)</span> : null}
          </span>
        </span>
        {summary ? <span style={{ flex: "none", height: 24, display: "inline-flex", alignItems: "center", padding: "0 10px", borderRadius: 999, background: M.card, boxShadow: `inset 0 0 0 1px ${G.rule}`, fontSize: 12, fontWeight: 700, color: M.raisin, ...TNUM }}>{fmtN(summary.totalOrders)} orders</span> : null}
      </div>
      {body}
    </section>
  );
}
