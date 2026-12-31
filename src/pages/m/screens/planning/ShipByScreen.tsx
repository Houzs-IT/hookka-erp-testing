// ===========================================================================
// Planning, "Ship by date": the open orders by the day they must leave, as the
// computer's first Planning tab shows them. Same read, words and groups
// (src/lib/ship-by.ts); the pace is worked out on the server.
// ===========================================================================
import { useMemo, useState } from "react";
import { useCachedJson } from "@/lib/cached-fetch";
import { PACE_WORDS, byShipDate, piecePlaces, whyLine, type Pace, type RunwayRow } from "@/lib/ship-by";
import { formatDate } from "@/lib/utils";
import { M } from "../../theme";
import { CHIP_COUNT, CHIP_ROW, CHIP_ROW_CLASS, chip, chipDot } from "../../lib/control-styles";
import { sem, type Tone } from "../delivery/ui-tokens";
import { CardTitleRow, EmptyState, ErrorState, Pill, RailCard, RefChip, RefRow, SectionRow, SkeletonCards } from "./ui";

const TONE: Record<Pace, Tone> = { BEHIND: "danger", TIGHT: "warning", ON_PACE: "success", NO_DATE: "neutral", READY: "info" };
const PAGE = 60;

export function ShipByScreen({ onOpenOrder }: { onOpenOrder: (orderId: string) => void }) {
  const { data, loading, error, refresh } = useCachedJson<{ today?: string; data?: RunwayRow[] }>("/api/planning/runway", 5);
  const [only, setOnly] = useState<Pace | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const rows = useMemo(() => (data?.data ?? []).filter((r) => r.pace !== "READY"), [data]);
  const groups = useMemo(() => byShipDate(only ? rows.filter((r) => r.pace === only) : rows, data?.today ?? ""), [rows, only, data]);
  const pick = (p: Pace | null) => { setOnly(p); setLimit(PAGE); };

  if (!data) {
    return (
      <div style={{ padding: "12px 18px 24px" }}>
        {error && !loading ? <ErrorState title="Could not load the orders" onRetry={refresh} /> : <SkeletonCards n={5} h={92} />}
      </div>
    );
  }
  if (!rows.length) {
    return (
      <div style={{ padding: "12px 18px 24px" }}>
        <EmptyState title="Nothing open" text="Every confirmed order is ready or delivered." />
      </div>
    );
  }
  const shown = groups.map((g, i) => {
    const before = groups.slice(0, i).reduce((n, x) => n + x.rows.length, 0);
    return { ...g, total: g.rows.length, rows: g.rows.slice(0, Math.max(0, limit - before)) };
  }).filter((g) => g.rows.length > 0);
  const left = groups.reduce((n, g) => n + g.rows.length, 0) - limit;

  return (
    <div style={{ paddingBottom: 24 }}>
      <div className={CHIP_ROW_CLASS} style={CHIP_ROW} role="group" aria-label="Pace">
        {([null, "BEHIND", "TIGHT", "ON_PACE", "NO_DATE"] as (Pace | null)[]).map((p) => (
          <button key={p ?? "all"} type="button" aria-pressed={only === p} onClick={() => pick(p)} style={chip(only === p)}>
            {p ? <span aria-hidden="true" style={chipDot(sem(TONE[p]))} /> : null}
            {p ? PACE_WORDS[p] : "All"}
            <span style={CHIP_COUNT}>{p ? rows.filter((r) => r.pace === p).length : rows.length}</span>
          </button>
        ))}
      </div>
      {!shown.length ? (
        <div style={{ padding: "12px 18px 0" }}>
          <EmptyState title="No order here" />
        </div>
      ) : null}
      {shown.map((g) => (
        <section key={g.key}>
          <SectionRow left={`${g.title.toUpperCase()} · ${g.total}`} />
          <div style={{ padding: "0 18px", display: "grid", gap: 10 }}>
            {g.rows.map((r) => {
              const { done, places } = piecePlaces(r.pieces);
              const why = whyLine(r);
              return (
                <RailCard key={r.soId} tone={TONE[r.pace]} onClick={() => onOpenOrder(r.soId)}>
                  <CardTitleRow code={r.soNo} pill={<Pill tone={TONE[r.pace]} label={PACE_WORDS[r.pace]} />} />
                  <div style={{ fontSize: 13, color: M.ink, marginTop: 4, overflowWrap: "anywhere" }}>
                    {r.customer}{r.dueDate ? ` · due ${formatDate(r.dueDate)}` : ""}
                  </div>
                  <RefRow>
                    {done > 0 ? <RefChip k="Done" v={`${done} of ${r.pieces.length}`} /> : null}
                    {places.map((p) => <RefChip key={p} k="" v={p} />)}
                  </RefRow>
                  {why ? <div style={{ fontSize: 12.5, color: sem(TONE[r.pace]), marginTop: 7, lineHeight: 1.4 }}>{why}</div> : null}
                </RailCard>
              );
            })}
          </div>
        </section>
      ))}
      {left > 0 ? (
        <div style={{ padding: "14px 18px 0" }}>
          <button type="button" onClick={() => setLimit((n) => n + PAGE)} style={{ width: "100%", height: 44, border: "none", borderRadius: 12, background: M.card, color: M.taupe, fontFamily: "inherit", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
            Show more ({left} left)
          </button>
        </div>
      ) : null}
    </div>
  );
}
