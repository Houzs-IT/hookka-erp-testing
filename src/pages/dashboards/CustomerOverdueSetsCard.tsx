import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CATEGORY_FILTERS, filterCustomersByProduction, PRODUCTION_FILTERS } from "@/api/lib/customer-overdue-sets";
import type { CategoryFilter, CustomerOverdueSets, OverdueSetsOrder, OverdueSetsSummary, ProductionFilter } from "@/api/lib/customer-overdue-sets";
import { fmtN } from "./dashboard-shared-lib";
import { OverdueOrderProgress } from "./OverdueOrderProgress";
import { orderStages } from "./ops-floor-lib";
import { CustomerAvatar, OrderIdentity, SetsMeter } from "./overdue-ui";

export interface CustomerOverdueSetsCardProps {
  summary: OverdueSetsSummary | null | undefined;
  isLoading: boolean;
  unavailableReason?: string;
  /** Owner 2026-12-03: lifted to the page so the same chip also filters Upcoming due orders. */
  productionFilter?: ProductionFilter;
  onProductionFilterChange?: (filter: ProductionFilter) => void;
  /** Owner 2026-12-04: Bedframe / Sofa, also shared with Upcoming due orders. */
  categoryFilter?: CategoryFilter;
  onCategoryFilterChange?: (filter: CategoryFilter) => void;
}

function LatePill({ days }: { days: number }) {
  return (
    <span className="inline-flex items-center rounded-full bg-[#FBE7E3] px-2 py-0.5 text-[11px] font-semibold text-[#9A3A2D] whitespace-nowrap">
      {fmtN(days)} d late
    </span>
  );
}

function CustomerRow({ customer, asOf, maxSets }: { customer: CustomerOverdueSets; asOf: string; maxSets: number }) {
  const oldestDaysLate = customer.orders.reduce((most, order) => Math.max(most, order.daysLate), 0);
  const share = maxSets > 0 ? Math.max(4, Math.round((customer.overdueSets / maxSets) * 100)) : 0;
  return (
    <details className="group border-b border-[#E2DDD8] last:border-b-0">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 px-4 py-2.5 hover:bg-[#F7F5F3] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#6B5C32] [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-4 w-4 shrink-0 text-[#9CA3AF] transition-transform group-open:rotate-90" aria-hidden="true" />
        <CustomerAvatar name={customer.customerName} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-[#1F1D1B]">{customer.customerName}</p>
          <p className="truncate text-xs text-[#6B7280]">
            {fmtN(customer.orders.length)} {customer.orders.length === 1 ? "order" : "orders"} · oldest due {customer.oldestDueDate}
          </p>
          <span className="mt-1.5 block h-1 w-full max-w-[240px] overflow-hidden rounded-full bg-[#F1EDE8]" aria-hidden="true">
            <span className="block h-full rounded-full bg-[#D9A79C]" style={{ width: `${share}%` }} />
          </span>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-3">
          <LatePill days={oldestDaysLate} />
          <p className="text-right text-base font-bold tabular-nums text-[#9A3A2D]">
            {fmtN(customer.overdueSets)} <span className="text-xs font-medium text-[#6B7280]">sets</span>
          </p>
        </div>
      </summary>
      <ul className="bg-[#FAF9F7] py-1 pl-4 pr-4 sm:pl-[60px]" aria-label={`Overdue orders for ${customer.customerName} as of ${asOf}`}>
        {customer.orders.map((order) => <OrderRow key={order.soId} order={order} />)}
      </ul>
    </details>
  );
}

/** Owner 2026-11-12: "每个order 都show current stage" — where the order's
 *  undispatched sets are now, in floor order: "Upholstery 3 · Packing 2 · Done 1". */
export function StageSummary({ stages }: { stages: OverdueSetsOrder["stages"] | undefined }) {
  const list = orderStages(stages);
  if (list.length === 0) return null;
  return (
    <span className="flex flex-wrap items-center gap-1" aria-label="Current stage">
      {list.map((s) => (
        <span
          key={s.stage}
          className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${s.stage === "DONE" ? "bg-[#E6F0E8] text-[#2F6B3F]" : s.stage === "NOT_STARTED" ? "bg-[#F0ECE9] text-[#6B7280]" : "bg-[#EFE9DC] text-[#6B5C32]"}`}
        >
          {s.label} <span className="ml-1 tabular-nums">{fmtN(s.sets)}</span>
        </span>
      ))}
    </span>
  );
}

function OrderRow({ order }: { order: OverdueSetsOrder }) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <li className="border-b border-[#EFEBE5] text-xs last:border-b-0">
      <details className="group/order" onToggle={(event) => setIsOpen(event.currentTarget.open)}>
        <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-4 gap-y-2 rounded-md px-1 py-2.5 hover:bg-[#F2EFEA] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#6B5C32] sm:flex-nowrap [&::-webkit-details-marker]:hidden">
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#9CA3AF] transition-transform group-open/order:rotate-90" aria-hidden="true" />
          <OrderIdentity
            soNo={order.soNo}
            customerPo={order.customerPo}
            customerState={order.customerState}
            extra={<span className="whitespace-nowrap">due {order.dueDate}</span>}
          />
          <span className="shrink-0"><LatePill days={order.daysLate} /></span>
          <span className="min-w-0 flex-1"><StageSummary stages={order.stages} /></span>
          <SetsMeter remaining={order.remainingSets} ordered={order.orderedSets} tone="red" />
        </summary>
        {isOpen && (
          <div className="pb-2 sm:pl-6">
            <OverdueOrderProgress soId={order.soId} soNo={order.soNo} />
          </div>
        )}
      </details>
    </li>
  );
}

export const PRODUCTION_FILTER_LABEL: Record<ProductionFilter, string> = {
  all: "All",
  inProduction: "In production",
  productionComplete: "Production complete",
};

export const CATEGORY_FILTER_LABEL: Record<CategoryFilter, string> = {
  all: "All products",
  BEDFRAME: "Bedframe",
  SOFA: "Sofa",
};

function FilterChip({ label, count, isSelected, onClick }: { label: string; count: number; isSelected: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={isSelected}
      onClick={onClick}
      className={`inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-xs font-medium sm:min-h-8 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#6B5C32] ${isSelected ? "border-[#6B5C32] bg-[#6B5C32] text-white" : "border-[#E2DDD8] bg-white text-[#4B5563] hover:bg-[#F7F5F3]"}`}
    >
      {label}
      <span className={`tabular-nums ${isSelected ? "text-white/80" : "text-[#9CA3AF]"}`}>{fmtN(count)}</span>
    </button>
  );
}

const sumSets = (customers: CustomerOverdueSets[]) => customers.reduce((sum, customer) => sum + customer.overdueSets, 0);

function ProductionFilterChips({ customers, selected, onSelect, category, onCategory }: {
  customers: CustomerOverdueSets[];
  selected: ProductionFilter;
  onSelect: (filter: ProductionFilter) => void;
  category: CategoryFilter;
  onCategory: (filter: CategoryFilter) => void;
}) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by product">
        {CATEGORY_FILTERS.map((filter) => (
          <FilterChip
            key={filter}
            label={CATEGORY_FILTER_LABEL[filter]}
            count={sumSets(filterCustomersByProduction(customers, selected, filter))}
            isSelected={filter === category}
            onClick={() => onCategory(filter)}
          />
        ))}
      </div>
      <span className="mx-1 hidden h-5 w-px bg-[#E2DDD8] sm:block" aria-hidden="true" />
      <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by production state">
      {PRODUCTION_FILTERS.map((filter) => {
        const setCount = sumSets(filterCustomersByProduction(customers, filter, category));
        const isSelected = filter === selected;
        return (
          <button
            key={filter}
            type="button"
            aria-pressed={isSelected}
            onClick={() => onSelect(filter)}
            className={`inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-xs font-medium sm:min-h-8 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#6B5C32] ${isSelected ? "border-[#6B5C32] bg-[#6B5C32] text-white" : "border-[#E2DDD8] bg-white text-[#4B5563] hover:bg-[#F7F5F3]"}`}
          >
            {PRODUCTION_FILTER_LABEL[filter]}
            <span className={`tabular-nums ${isSelected ? "text-white/80" : "text-[#9CA3AF]"}`}>{fmtN(setCount)}</span>
          </button>
        );
      })}
      </div>
    </div>
  );
}

function CardMessage({ text }: { text: string }) {
  return <p className="px-4 py-6 text-center text-sm text-[#6B7280]">{text}</p>;
}

export function CustomerOverdueSetsCard({ summary, isLoading, unavailableReason, productionFilter: controlledFilter, onProductionFilterChange, categoryFilter: controlledCategory, onCategoryFilterChange }: CustomerOverdueSetsCardProps) {
  const [localFilter, setLocalFilter] = useState<ProductionFilter>("all");
  const productionFilter = controlledFilter ?? localFilter;
  const setProductionFilter = onProductionFilterChange ?? setLocalFilter;
  const [localCategory, setLocalCategory] = useState<CategoryFilter>("all");
  const categoryFilter = controlledCategory ?? localCategory;
  const setCategoryFilter = onCategoryFilterChange ?? setLocalCategory;
  const visibleCustomers = summary ? filterCustomersByProduction(summary.customers, productionFilter, categoryFilter) : [];
  const visibleSets = visibleCustomers.reduce((sum, customer) => sum + customer.overdueSets, 0);
  const maxVisibleSets = visibleCustomers.reduce((most, customer) => Math.max(most, customer.overdueSets), 0);
  const body = (() => {
    if (summary) {
      if (summary.customers.length === 0) return <CardMessage text="Nothing overdue. Every order past its delivery date has been fully delivered." />;
      return visibleCustomers.length === 0
        ? <CardMessage text={`No overdue ${categoryFilter === "all" ? "orders" : `${CATEGORY_FILTER_LABEL[categoryFilter].toLowerCase()} orders`}${productionFilter === "all" ? "" : ` are ${PRODUCTION_FILTER_LABEL[productionFilter].toLowerCase()}`}.`} />
        : visibleCustomers.map((customer) => <CustomerRow key={customer.customerId ?? customer.customerName} customer={customer} asOf={summary.asOf} maxSets={maxVisibleSets} />);
    }
    if (isLoading) return <CardMessage text="Loading overdue sets…" />;
    return <CardMessage text={`Overdue sets could not be loaded${unavailableReason ? ` (${unavailableReason})` : ""}. This is not a zero.`} />;
  })();

  return (
    <Card id="sales-overdue-sets" className="scroll-mt-[var(--dash-sticky-top,0px)]">
      <CardHeader className="pb-3">
        <CardTitle>Customer overdue sets{summary ? ` · ${fmtN(visibleSets)}` : ""}</CardTitle>
        <p className="mt-0.5 text-xs text-[#6B7280]">
          Sets not yet dispatched on orders past the customer's delivery date, by customer. Tap a customer for its orders, then an order to see where each item is now.
          {summary && summary.ordersWithoutCustomerDate > 0 && (
            <span className="text-[#9C6F1E]"> {fmtN(summary.ordersWithoutCustomerDate)} {summary.ordersWithoutCustomerDate === 1 ? "order has" : "orders have"} no delivery date and {summary.ordersWithoutCustomerDate === 1 ? "is" : "are"} not counted.</span>
          )}
        </p>
        {summary && summary.customers.length > 0 && (
          <ProductionFilterChips customers={summary.customers} selected={productionFilter} onSelect={setProductionFilter} category={categoryFilter} onCategory={setCategoryFilter} />
        )}
      </CardHeader>
      <CardContent className="p-0">
        <div className="max-h-[480px] overflow-y-auto border-t border-[#E2DDD8]">{body}</div>
      </CardContent>
    </Card>
  );
}
