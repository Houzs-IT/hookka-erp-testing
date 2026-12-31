// System Health, under the front-end speed table: why a page froze for over 1 s.
// Rows come from GET /api/admin/health/fe-perf (`freezes`); Chrome and Edge report them.
import type { FreezeStart } from "@/lib/freeze-cause";

export type FreezeCauseRow = {
  route: string;
  by: string;
  file: string;
  fn: string;
  at: number;
  after: string;
  hits: number;
  worstMs: number;
  scriptMs: number;
  drawMs: number;
};

const STARTED_BY: Record<FreezeStart, string> = {
  click: "A click or tap",
  typing: "Typing",
  timer: "A timer",
  response: "A server answer",
  "screen-update": "A screen update",
  promise: "A step that waited for something",
  frame: "An animation step",
  event: "Something on the page",
  "page-load": "Loading the page's code",
  callback: "A background step",
  unknown: "Not known",
};

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export function FreezeCauses({ rows }: { rows: FreezeCauseRow[] }) {
  if (rows.length === 0) return null;
  return (
    <div className="mt-3 border-t border-[#E2DDD8] pt-2">
      <p className="text-xs font-medium text-[#1F1D1B]">Why a page froze for over 1 second</p>
      <ul className="max-h-56 overflow-y-auto text-xs text-[#5A5550]">
        {rows.map((r, i) => (
          <li key={i} className="border-b border-[#F5F2EE] py-1.5">
            <div>
              <span className="font-mono text-[11px] text-[#1F1D1B]">{r.route}</span>
              {" "}froze {seconds(r.worstMs)}{r.hits > 1 ? ` at worst, ${r.hits} times` : ""}. Started by:{" "}
              {STARTED_BY[r.by as FreezeStart] ?? STARTED_BY.unknown}
              {r.after ? <>, just after the answer from <span className="font-mono text-[11px]">{r.after}</span></> : null}.
            </div>
            <div className="break-all text-[11px] text-[#8B8580]">
              {r.file
                ? `Code: ${r.file}${r.fn ? `, function ${r.fn}` : ""}${r.at >= 0 ? `, position ${r.at}` : ""} (${seconds(r.scriptMs)})`
                : "None of our code ran long"}
              {r.drawMs > 0 ? `. Drawing the screen: ${seconds(r.drawMs)}` : ""}
              {r.file.startsWith("react-") ? ". This file is the screen library at work: the browser cannot name our own step inside it" : ""}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
