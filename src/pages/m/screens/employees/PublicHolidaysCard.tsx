// PublicHolidaysCard — read-only list of the public holidays that payroll leaves out of the absent-day count (Phase 5). The same key
// desktop's panel edits (GET /api/kv-config/public_holidays, no permission gate); adding and removing a date stays on desktop.
import { useMemo } from "react";
import { CalendarHeart } from "lucide-react";
import { useCachedJson } from "@/lib/cached-fetch";
import { M } from "../../theme";
import { dayHeading } from "./employees-format";
import { CARD, CARD_HEAD, CARD_TITLE, COUNT_PILL, INNER } from "./employees-styles";
import { holidaysByYear, parseHolidayDates } from "./public-holidays-model";

export default function PublicHolidaysCard() {
  const res = useCachedJson<{ data?: unknown }>("/api/kv-config/public_holidays", 300);
  const dates = useMemo(() => parseHolidayDates(res.data?.data), [res.data]);
  const years = useMemo(() => holidaysByYear(dates), [dates]);
  return (
    <section aria-label="Public holidays" style={{ ...CARD, margin: "12px 18px 0" }}>
      <div style={CARD_HEAD}>
        <CalendarHeart size={16} strokeWidth={2} color="#6B5C32" />
        <span style={CARD_TITLE}>Public holidays</span>
        <span style={COUNT_PILL}>{res.data === null ? "…" : dates.length}</span>
      </div>
      <div style={{ padding: "0 14px 12px", fontSize: 12, color: M.ink }}>Not counted as absent days in payroll. Edit on desktop.</div>
      {res.data === null && !res.loading && res.error ? <div style={{ padding: "0 14px 12px", fontSize: 12.5, color: M.ink }}>Couldn't load.</div> : null}
      {res.data !== null && dates.length === 0 ? <div style={{ padding: "0 14px 12px", fontSize: 12.5, color: M.ink }}>No public holidays set.</div> : null}
      <div style={{ display: "grid", gap: 8, padding: "0 10px 10px" }}>
        {years.map((y) => (
          <div key={y.year} style={INNER}>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.8, color: M.taupe }}>{y.year}</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
              {y.dates.map((d) => (
                <span key={d} style={{ padding: "3px 8px", borderRadius: 6, background: "#F4EFE6", color: "#6B5C32", fontSize: 12, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{dayHeading(d)}</span>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
