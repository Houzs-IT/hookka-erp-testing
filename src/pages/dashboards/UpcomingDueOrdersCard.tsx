import { ChevronRight } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { filterUpcomingByProduction } from "@/api/lib/customer-overdue-sets";
import type { ProductionFilter, UpcomingDueDate, UpcomingDueOrder, UpcomingDueSummary } from "@/api/lib/customer-overdue-sets";
import { fmtN } from "./dashboard-shared-lib";
import { PRODUCTION_FILTER_LABEL, StageSummary } from "./CustomerOverdueSetsCard";

// HK-0180 (Violet, 2026-12-01): orders whose customer delivery date is today or
// in the next 20 days (21-day window, owner 2026-12-03), one group per date with its order and set totals.

export interface UpcomingDueOrdersCardProps {
  summary: UpcomingDueSummary | null | undefined;
  isLoading: boolean;
  unavailableReason?: string;
  /** Owner 2026-12-03: follows the "Customer overdue sets" production chip. */
  productionFilter?: ProductionFilter;
}

function dateLabel(date: string, asOf: string): string {
  const days = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${asOf}T00:00:00Z`)) / 86_400_000);
  const day = new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  return days === 0 ? `Today · ${day}` : days === 1 ? `Tomorrow · ${day}` : day;
}

function OrderRow({ order }: { order: UpcomingDueOrder }) {
  return (
    <li className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 border-b border-[#EFEBE5] py-2 text-xs last:border-b-0 sm:min-h-0">
      <span className="font-mono text-[#6B5C32]">{order.soNo ?? "(no number)"}</span>
      <span className="font-medium text-[#1F1D1B]">{order.customerName}</span>
      {order.customerPo && <span className="text-[#6B7280]">{/^PO/i.test(order.customerPo) ? order.customerPo : `PO ${order.customerPo}`}</span>}
      {order.customerState && <span className="text-[#6B7280]">{order.customerState}</span>}
      <StageSummary stages={order.stages} />
      <span className="ml-auto tabular-nums text-[#1F1D1B]">
        <span className="font-semibold">{fmtN(order.remainingSets)}</span> of {fmtN(order.orderedSets)} sets to dispatch
      </span>
    </li>
  );
}

function DateRow({ group, asOf }: { group: UpcomingDueDate; asOf: string }) {
  return (
    <details className="group border-b border-[#E2DDD8] last:border-b-0" open={group.date === asOf}>
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 px-4 py-2.5 hover:bg-[#F7F5F3] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#6B5C32] [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-4 w-4 shrink-0 text-[#9CA3AF] transition-transform group-open:rotate-90" aria-hidden="true" />
        <p className="min-w-0 flex-1 truncate text-sm font-medium text-[#1F1D1B]">{dateLabel(group.date, asOf)}</p>
        <p className="shrink-0 text-xs text-[#6B7280] tabular-nums">
          {fmtN(group.totalOrders)} {group.totalOrders === 1 ? "order" : "orders"}
        </p>
        <p className="shrink-0 text-right text-base font-bold tabular-nums text-[#9A7B2E]">
          {fmtN(group.totalSets)} <span className="text-xs font-medium text-[#6B7280]">sets</span>
        </p>
      </summary>
      <ul className="bg-[#FAF9F7] px-4 py-1" aria-label={`Orders due ${group.date}`}>
        {group.orders.map((order) => <OrderRow key={order.soId} order={order} />)}
      </ul>
    </details>
  );
}

function CardMessage({ text }: { text: string }) {
  return <p className="px-4 py-6 text-center text-sm text-[#6B7280]">{text}</p>;
}

export function UpcomingDueOrdersCard({ summary: fullSummary, isLoading, unavailableReason, productionFilter = "all" }: UpcomingDueOrdersCardProps) {
  const summary = fullSummary ? filterUpcomingByProduction(fullSummary, productionFilter) : fullSummary;
  const filterLabel = productionFilter === "all" ? null : PRODUCTION_FILTER_LABEL[productionFilter];
  const body = (() => {
    if (summary) {
      if (summary.dates.length === 0) {
        return <CardMessage text={filterLabel
          ? `No orders due in the next ${summary.days} days are ${filterLabel.toLowerCase()}.`
          : `No orders with sets left to dispatch are due in the next ${summary.days} days.`} />;
      }
      return summary.dates.map((group) => <DateRow key={group.date} group={group} asOf={summary.asOf} />);
    }
    if (isLoading) return <CardMessage text="Loading upcoming due orders…" />;
    return <CardMessage text={`Upcoming due orders could not be loaded${unavailableReason ? ` (${unavailableReason})` : ""}. This is not a zero.`} />;
  })();

  return (
    <Card id="sales-upcoming-due" className="scroll-mt-[var(--dash-sticky-top,0px)]">
      <CardHeader className="pb-3">
        <CardTitle>
          Upcoming due orders{summary ? ` · ${fmtN(summary.totalOrders)} orders · ${fmtN(summary.totalSets)} sets` : ""}
        </CardTitle>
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
