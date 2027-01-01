// The two lists a maintenance can leave behind. Nothing is drawn when there is nothing to do.
import { useState, type ReactNode } from "react";
import { getCurrentUser } from "@/lib/auth";
import { useCachedJson } from "@/lib/cached-fetch";
import {
  decide, KEPT_ITEMS_URL, keptItemName, leftovers, pressedAt, REFUSED_CLOCK_INS_URL, type KeptItem, type RefusedClockIn,
} from "@/lib/maintenance-leftovers";

const BUTTON = "min-h-11 shrink-0 rounded-md border border-[#D9D4C7] bg-white px-3 text-sm font-medium text-[#1F1D1B] hover:bg-[#FAF8F3] disabled:opacity-50 md:min-h-8 md:text-xs";

function Panel({ title, hint, wrong, className, children }: { title: string; hint: string; wrong: string | null; className: string; children: ReactNode }) {
  return (
    <section aria-label={title} className={`rounded-md border border-[#E2DDD8] bg-[#FAF9F7] px-3 py-2 text-[13px] text-[#6B7280] md:text-xs ${className}`}>
      <p className="font-medium text-[#1F1D1B]">{title}</p>
      <p>{hint}</p>
      {wrong && <p role="alert" className="mt-1 font-medium text-[#9A3A2D]">{wrong}</p>}
      <ul className="mt-1 max-h-64 overflow-y-auto">{children}</ul>
    </section>
  );
}

function useDecide(refresh: () => void) {
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState<string | null>(null);
  const send = async (url: string, body?: unknown) => {
    setBusy(true);
    setWrong(await decide(url, body));
    setBusy(false);
    refresh();
  };
  return { busy, wrong, send };
}

/** Attendance: who pressed clock in or out while the system was closed. */
export function RefusedClockIns({ className = "" }: { className?: string }) {
  const { data, refresh } = useCachedJson<unknown>(REFUSED_CLOCK_INS_URL, 60);
  const { busy, wrong, send } = useDecide(refresh);
  const rows = leftovers<RefusedClockIn>(data);
  if (rows.length === 0) return null;
  return (
    <Panel
      title="Pressed during maintenance"
      hint="These people tried to clock in or out while the system was closed. Nothing was recorded. Ask them, then key in the time."
      wrong={wrong}
      className={className}
    >
      {rows.map((r) => (
        <li key={r.id} className="flex items-center justify-between gap-3 border-t border-[#E2DDD8] py-1.5">
          <span>
            <span className="font-medium text-[#1F1D1B]">{r.name || "Unknown person"}</span>
            {r.empNo && ` · ${r.empNo}`} · {r.out ? "Clock out" : "Clock in"} · <span className="whitespace-nowrap">{pressedAt(r.at)}</span>
          </span>
          <button type="button" disabled={busy} className={BUTTON} onClick={() => void send(`${REFUSED_CLOCK_INS_URL}/clear`, { ids: [r.id] })}>Done</button>
        </li>
      ))}
    </Panel>
  );
}

/** Mail Center, Super Admin only: what arrived during maintenance and could not be put back. */
export function KeptItems({ className = "" }: { className?: string }) {
  const allowed = getCurrentUser()?.role?.toUpperCase() === "SUPER_ADMIN";
  const { data, refresh } = useCachedJson<unknown>(allowed ? KEPT_ITEMS_URL : null, 60);
  const { busy, wrong, send } = useDecide(refresh);
  const rows = leftovers<KeptItem>(data);
  if (rows.length === 0) return null;
  return (
    <Panel
      title="Arrived during maintenance, not saved yet"
      hint="The system tried to save these and could not. Try again saves them within 5 minutes. Remove takes them off for good."
      wrong={wrong}
      className={className}
    >
      {rows.map((r) => (
        <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-[#E2DDD8] py-1.5">
          <span className="min-w-0 flex-1 basis-56">
            <span className="font-medium text-[#1F1D1B]">{keptItemName(r)}</span> · {pressedAt(r.at)}
            <span className="block">{r.why}</span>
          </span>
          <span className="flex gap-2">
            <button type="button" disabled={busy} className={BUTTON} onClick={() => void send(`${KEPT_ITEMS_URL}/${encodeURIComponent(r.id)}/again`)}>Try again</button>
            <RemoveButton busy={busy} go={() => void send(`${KEPT_ITEMS_URL}/${encodeURIComponent(r.id)}/settled`)} />
          </span>
        </li>
      ))}
    </Panel>
  );
}

/** Asked twice: the content is gone afterwards. */
function RemoveButton({ busy, go }: { busy: boolean; go: () => void }) {
  const [sure, setSure] = useState(false);
  return (
    <button type="button" disabled={busy} className={BUTTON} onClick={() => (sure ? go() : setSure(true))} onBlur={() => setSure(false)}>
      {sure ? "Remove for good?" : "Remove"}
    </button>
  );
}
