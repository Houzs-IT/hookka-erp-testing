// What a finance report says about itself, above its figures: still loading,
// could not load, another choice's figures, or how old the figures are.
import { reportStamp } from "@/lib/report-loader";
import type { Report } from "@/lib/use-report";

const BTN = "h-[28px] rounded-lg border border-[#D9D3CA] bg-white px-3 text-[12px] font-semibold text-[#1F1D1B] cursor-pointer hover:bg-[#F0ECE9]";

export function ReportNotice({ report, what, asked, shown }: {
  report: Pick<Report<unknown, unknown>, "data" | "current" | "error" | "slow" | "updating" | "behind" | "builtAt" | "reload">;
  /** "the P&L" */
  what: string;
  /** The words for the choice asked for, and for the figures on screen. */
  asked?: string;
  shown?: string;
}) {
  const { data, current, error, slow, updating, behind, builtAt, reload } = report;
  const has = data !== null;
  const stamp = reportStamp(builtAt);
  if (error) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 rounded-[10px] border border-[#E8B9B0] bg-[#FBEDEA] px-3.5 py-2.5 text-[13px] text-[#9A3A2D]">
        <span className="flex-1">
          Could not load {what}{asked ? ` for ${asked}` : ""}. {error}
          {has && ` The figures below are ${shown ? `for ${shown}` : "the earlier ones"}${stamp ? `, updated ${stamp}` : ""}.`}
        </span>
        <button type="button" className={BTN} onClick={reload}>Try again</button>
      </div>
    );
  }
  if (!current) {
    const words = `${slow ? "Still working…" : "Loading"}${slow ? "" : asked ? ` ${asked}…` : "…"}`;
    if (!has) return <div role="status" className="py-12 text-center text-sm text-[#6B7280]">{slow ? "Still working…" : "Loading…"}</div>;
    return <div role="status" className="text-[12.5px] font-semibold text-[#7A5712]">{words}{shown ? ` The figures below are still for ${shown}.` : ""}</div>;
  }
  if (behind) {
    return (
      <div role="status" className="flex flex-wrap items-center gap-3 text-[12.5px] text-[#7A5712]">
        Newer figures are still being prepared, press Refresh.{stamp ? ` Updated ${stamp}.` : ""}
        <button type="button" className={BTN} onClick={reload}>Refresh</button>
      </div>
    );
  }
  const text = [updating ? "Updating…" : "", stamp ? `Updated ${stamp}` : ""].filter(Boolean).join(" · ");
  return text ? <div role="status" className="text-right text-[11.5px] text-[#6B7280]">{text}</div> : null;
}
