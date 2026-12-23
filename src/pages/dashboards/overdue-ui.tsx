// Shared look for the Sales tab's "Customer overdue sets" and "Upcoming due
// orders" cards (owner 2026-12-03: "调整UI 更好看"). Same data, same rows —
// only the layout: an aligned order line (order · stage · sets meter) and a
// calendar-style date badge.
import { fmtN } from "./dashboard-shared-lib";

/** "2 of 4 sets" with a small bar: how much of the order is still to dispatch. */
export function SetsMeter({ remaining, ordered, tone = "gold" }: { remaining: number; ordered: number; tone?: "red" | "gold" }) {
  const pct = ordered > 0 ? Math.min(100, Math.round((remaining / ordered) * 100)) : 0;
  const fill = tone === "red" ? "bg-[#C2553F]" : "bg-[#B08D3C]";
  return (
    <span className="flex w-[118px] shrink-0 flex-col items-end gap-1" aria-label={`${remaining} of ${ordered} sets to dispatch`}>
      <span className="text-xs tabular-nums text-[#6B7280]">
        <span className="text-sm font-semibold text-[#1F1D1B]">{fmtN(remaining)}</span> / {fmtN(ordered)} sets
      </span>
      <span className="h-1 w-full overflow-hidden rounded-full bg-[#ECE7E0]" aria-hidden="true">
        <span className={`block h-full rounded-full ${fill}`} style={{ width: `${pct}%` }} />
      </span>
    </span>
  );
}

/** Order number + customer on the first line, PO · state underneath. */
export function OrderIdentity({ soNo, customerName, customerPo, customerState, extra }: {
  soNo: string | null;
  customerName?: string;
  customerPo: string | null;
  customerState: string | null;
  extra?: React.ReactNode;
}) {
  const po = customerPo ? (/^PO/i.test(customerPo) ? customerPo : `PO ${customerPo}`) : null;
  const sub = [po, customerState].filter(Boolean).join(" · ");
  return (
    <span className="flex min-w-0 flex-col gap-0.5 sm:w-[260px] sm:shrink-0">
      <span className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 font-mono text-[12.5px] font-semibold text-[#6B5C32]">{soNo ?? "(no number)"}</span>
        {customerName && <span className="truncate text-[13px] font-medium text-[#1F1D1B]">{customerName}</span>}
      </span>
      {(sub || extra) && (
        <span className="flex min-w-0 items-center gap-2 text-[11.5px] text-[#8A8178]">
          {sub && <span className="truncate">{sub}</span>}
          {extra}
        </span>
      )}
    </span>
  );
}

/** Calendar tile: weekday over the day number; today red, tomorrow amber. */
export function DateBadge({ date, daysAhead }: { date: string; daysAhead: number }) {
  const d = new Date(`${date}T00:00:00Z`);
  const weekday = d.toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
  const day = d.getUTCDate();
  const tone = daysAhead === 0
    ? "bg-[#FBE7E3] text-[#9A3A2D] ring-[#F1C9C0]"
    : daysAhead === 1
      ? "bg-[#FBF1DD] text-[#8A6417] ring-[#EED9AE]"
      : "bg-white text-[#4B5563] ring-[#E2DDD8]";
  return (
    <span className={`flex h-10 w-10 shrink-0 flex-col items-center justify-center rounded-lg ring-1 ${tone}`} aria-hidden="true">
      <span className="text-[9.5px] font-semibold uppercase leading-none tracking-wide opacity-80">{weekday}</span>
      <span className="mt-0.5 text-[15px] font-bold leading-none tabular-nums">{day}</span>
    </span>
  );
}

/** Round initial for a customer row. */
export function CustomerAvatar({ name }: { name: string }) {
  const initial = (name.trim()[0] ?? "?").toUpperCase();
  return (
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#EFE9DC] text-[13px] font-bold text-[#6B5C32]" aria-hidden="true">
      {initial}
    </span>
  );
}
