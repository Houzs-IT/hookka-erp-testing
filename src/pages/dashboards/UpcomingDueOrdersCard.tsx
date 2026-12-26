import { memo } from "react";
import { ChevronRight } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { categorySetsLabel, filterUpcomingByProduction, upcomingSetsByCategory } from "@/api/lib/customer-overdue-sets";
import type { CategoryFilter, CategorySetCounts, ProductionFilter, UpcomingDueDate, UpcomingDueOrder, UpcomingDueSummary } from "@/api/lib/customer-overdue-sets";
import { fmtN } from "./dashboard-shared-lib";
import { StageSummary } from "./CustomerOverdueSetsCard";
import { CATEGORY_FILTER_LABEL, PRODUCTION_FILTER_LABEL } from "./overdue-filter-labels";
import { DateBadge, OrderIdentity, SetsMeter } from "./overdue-ui";

// HK-0180 (Violet, 2026-12-01): orders whose customer delivery date is today or
// in the next 20 days (21-day window, owner 2026-12-03), one group per date with its order and set totals.

export interface UpcomingDueOrdersCardProps {
  summary: UpcomingDueSummary | null | undefined;
  isLoading: boolean;
  /** Owner 2026-12-03: follows the "Customer overdue sets" production chip. */
  productionFilter?: ProductionFilter;
  /** Owner 2026-12-04: follows the Bedframe / Sofa chip too. */
  categoryFilter?: CategoryFilter;
}

function daysAhead(date: string, asOf: string): number {
  return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${asOf}T00:00:00Z`)) / 86_400_000);
}

function dateLabel(date: string, asOf: string): string {
  const days = daysAhead(date, asOf);
  const day = new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  return days === 0 ? `Today · ${day}` : days === 1 ? `Tomorrow · ${day}` : day;
}

/** Week band a date falls in, counted from today: 21 days read as three weeks. */
function weekBand(date: string, asOf: string): string {
  const days = daysAhead(date, asOf);
  return days < 7 ? "This week · next 7 days" : days < 14 ? "Next week" : "In 2–3 weeks";
}

interface BandTotals { orders: number; sets: number; category: CategorySetCounts }

/** Owner 2026-12-05: each week band header totals its dates (orders, sofa / bedframe, sets). */
function bandTotals(dates: UpcomingDueDate[], asOf: string, byDate?: Map<string, CategorySetCounts>): Map<string, BandTotals> {
  const out = new Map<string, BandTotals>();
  for (const group of dates) {
    const band = weekBand(group.date, asOf);
    const t = out.get(band) ?? { orders: 0, sets: 0, category: { sofaSets: 0, bedframeSets: 0 } };
    t.orders += group.totalOrders;
    t.sets += group.totalSets;
    const c = byDate?.get(group.date);
    if (c) { t.category.sofaSets += c.sofaSets; t.category.bedframeSets += c.bedframeSets; }
    out.set(band, t);
  }
  return out;
}

function BandHeader({ band, totals, showCategory }: { band: string; totals: BandTotals | undefined; showCategory: boolean }) {
  const categoryLabel = showCategory && totals ? categorySetsLabel(totals.category) : null;
  return (
    <div className="sticky top-0 z-[1] flex items-center gap-3 border-b border-[#E2DDD8] bg-[#F7F5F3] px-4 py-1.5 text-[11px]">
      <p className="min-w-0 flex-1 truncate font-semibold uppercase tracking-wide text-[#8A8178]">{band}</p>
      {totals && (
        <p className="shrink-0 tabular-nums text-[#6B7280]">
          {fmtN(totals.orders)} {totals.orders === 1 ? "order" : "orders"}
          {categoryLabel && <span className="font-semibold text-[#6B5C32]"> · {categoryLabel}</span>}
          <span className="font-bold text-[#9A7B2E]"> · {fmtN(totals.sets)} sets</span>
        </p>
      )}
    </div>
  );
}

function OrderRow({ order }: { order: UpcomingDueOrder }) {
  return (
    <li className="flex min-h-11 flex-wrap items-center gap-x-4 gap-y-2 border-b border-[#EFEBE5] py-2.5 text-xs last:border-b-0 sm:flex-nowrap">
      <OrderIdentity soNo={order.soNo} customerName={order.customerName} customerPo={order.customerPo} customerState={order.customerState} />
      <span className="min-w-0 flex-1"><StageSummary stages={order.stages} /></span>
      <SetsMeter remaining={order.remainingSets} ordered={order.orderedSets} />
    </li>
  );
}

function DateRow({ group, asOf, categorySets }: { group: UpcomingDueDate; asOf: string; categorySets: string | null }) {
  return (
    <details className="group border-b border-[#E2DDD8] last:border-b-0" open={group.date === asOf}>
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 px-4 py-2.5 hover:bg-[#F7F5F3] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#6B5C32] [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-4 w-4 shrink-0 text-[#9CA3AF] transition-transform group-open:rotate-90" aria-hidden="true" />
        <DateBadge date={group.date} daysAhead={daysAhead(group.date, asOf)} />
        <p className="min-w-0 flex-1 truncate text-sm font-semibold text-[#1F1D1B]">{dateLabel(group.date, asOf)}</p>
        <p className="shrink-0 text-xs text-[#6B7280] tabular-nums">
          {fmtN(group.totalOrders)} {group.totalOrders === 1 ? "order" : "orders"}
        </p>
        {categorySets && <p className="hidden shrink-0 text-xs font-medium text-[#6B5C32] tabular-nums sm:block">{categorySets}</p>}
        <p className="shrink-0 text-right text-base font-bold tabular-nums text-[#9A7B2E]">
          {fmtN(group.totalSets)} <span className="text-xs font-medium text-[#6B7280]">sets</span>
        </p>
      </summary>
      <ul className="bg-[#FAF9F7] py-1 pl-4 pr-4 sm:pl-[72px]" aria-label={`Orders due ${group.date}`}>
        {group.orders.map((order) => <OrderRow key={order.soId} order={order} />)}
      </ul>
    </details>
  );
}

function CardMessage({ text }: { text: string }) {
  return <p className="px-4 py-6 text-center text-sm text-[#6B7280]">{text}</p>;
}

function UpcomingDueOrdersCardImpl({ summary: fullSummary, isLoading, productionFilter = "all", categoryFilter = "all" }: UpcomingDueOrdersCardProps) {
  const summary = fullSummary ? filterUpcomingByProduction(fullSummary, productionFilter, categoryFilter) : fullSummary;
  const filterParts = [
    categoryFilter === "all" ? null : CATEGORY_FILTER_LABEL[categoryFilter],
    productionFilter === "all" ? null : PRODUCTION_FILTER_LABEL[productionFilter],
  ].filter((part): part is string => part !== null);
  const filterLabel = filterParts.length > 0 ? filterParts.join(" · ") : null;
  // Sofa / Bedframe split, only in the All products view (a chip already shows one category).
  const categorySets = fullSummary && categoryFilter === "all" ? upcomingSetsByCategory(fullSummary, productionFilter) : null;
  const body = (() => {
    if (summary) {
      if (summary.dates.length === 0) {
        return <CardMessage text={filterLabel
          ? `No orders due in the next ${summary.days} days match ${filterLabel}.`
          : `No orders with sets left to dispatch are due in the next ${summary.days} days.`} />;
      }
      const totalsByBand = bandTotals(summary.dates, summary.asOf, categorySets?.byDate);
      return summary.dates.map((group, index) => {
        const band = weekBand(group.date, summary.asOf);
        const showBand = index === 0 || weekBand(summary.dates[index - 1].date, summary.asOf) !== band;
        return (
          <div key={group.date}>
            {showBand && <BandHeader band={band} totals={totalsByBand.get(band)} showCategory={categorySets !== null} />}
            <DateRow group={group} asOf={summary.asOf} categorySets={categorySetsLabel(categorySets?.byDate.get(group.date))} />
          </div>
        );
      });
    }
    if (isLoading) return <CardMessage text="Loading upcoming due orders…" />;
    return <CardMessage text={"Upcoming due orders could not be loaded. This is not a zero. Reload in a minute."} />;
  })();

  return (
    <Card id="sales-upcoming-due" className="scroll-mt-[var(--dash-sticky-top,0px)]">
      <CardHeader className="pb-3">
        <CardTitle>
          Upcoming due orders{summary ? ` · ${fmtN(summary.totalOrders)} orders · ${fmtN(summary.totalSets)} sets` : ""}
        </CardTitle>
        {categorySets && categorySetsLabel(categorySets.total) && (
          <p className="mt-0.5 text-xs font-medium text-[#6B5C32] tabular-nums">{categorySetsLabel(categorySets.total)} (sofa: 1 order = 1 set)</p>
        )}
        {filterLabel && (
          <p className="mt-1 inline-flex w-fit items-center rounded-full bg-[#6B5C32] px-2.5 py-0.5 text-[11px] font-medium text-white">
            Showing: {filterLabel}
          </p>
        )}
        <p className="mt-0.5 text-xs text-[#6B7280]">
          Orders with sets not yet dispatched whose customer delivery date is today or in the next {summary?.days ? summary.days - 1 : 20} days, by date. Tap a date for its orders.
        </p>
      </CardHeader>
      <CardContent className="p-0">
        <div className="max-h-[480px] overflow-y-auto border-t border-[#E2DDD8]">{body}</div>
      </CardContent>
    </Card>
  );
}

// Memoised (dashboard memo pass, 2026-12-26): pure render-skip when props are
// unchanged — no visual or behavioural change.
export const UpcomingDueOrdersCard = memo(UpcomingDueOrdersCardImpl);
