// ===========================================================================
// WIP detail — /m/inventory/wip.<id> ("Work in progress").
//
//   the row        GET /api/inventory/wip (no per-id endpoint; a copy saved in the last 5 min is reused, no request)
//   breakdown      GET /api/stock/breakdown?type=WIP&itemId=<wipCode>
//
// Job cards are the breakdown's lots (no worker is recorded on them). The
// movement history is the labour-minute ledger — minutes, never pieces. A
// negative row has no age (desktop shows "—").
// ===========================================================================
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { cachedFetchJsonResult } from "@/lib/cached-fetch";
import { usePermissions } from "@/lib/use-permission";
import { CloudOff, Lock, PackageOpen } from "lucide-react";
import type { StockMovement, WipLot } from "@/lib/stock-breakdown";
import {
  ageLabel, ageTone, dateLabel, deptLabel, plainQty, q2, titleCase, wipAge, wipTitle,
} from "../../lib/inventory-lib";
import { StateCard } from "../threepl/tpl-kit";
import { useWipForDetail, useBreakdown } from "./inv-data";
import { BreakdownGate, DetailFrame, ServerNotices } from "./inv-detail";
import { DocCard, Hero, Label, Notice, Skeletons, StateLine, Tiles, type BadgeSpec } from "./inv-kit";
import { TONE, X } from "./inv-style";

const newestFirst = (a: { date: string }, b: { date: string }) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0);

/**
 * Open the production order behind a WIP source row. The WIP payload carries the PO number and job-card id but not the PO id
 * (and the production board only lists ~1,000 open orders, 4% of the sources), so the exact-key endpoint the scan page already
 * uses resolves it on tap: GET /api/production-orders/scan-lookup?code=<job card id | PO no> (production-orders:read gate).
 * Nothing is fetched until a tap and the full WIP list is never re-read.
 */
function useOpenSourceOrder() {
  const navigate = useNavigate();
  const { hasPermission } = usePermissions();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const can = hasPermission("production-orders", "read");
  const open = async (poCode: string, jobCardId: string) => {
    if (busy) return;
    setErr(null);
    setBusy(poCode);
    let id: string | null = null;
    let failed = false;
    for (const code of [jobCardId, poCode].filter(Boolean)) {
      const r = await cachedFetchJsonResult<{ data?: { id?: string; poNo?: string }[] }>(`/api/production-orders/scan-lookup?code=${encodeURIComponent(code)}`);
      if (!r.ok) { failed = true; break; }
      const hit = (r.data?.data ?? []).find((o) => o.poNo === poCode) ?? null;
      if (hit?.id) { id = hit.id; break; }
    }
    setBusy(null);
    if (id) { navigate(`/m/production/${encodeURIComponent(id)}`); return; }
    setErr(failed ? `Couldn’t open ${poCode}: the lookup failed. Try again.` : `Couldn’t find production order ${poCode}.`);
  };
  return { can, busy, err, open };
}

export function WipDetail({ id }: { id: string }) {
  const open = useOpenSourceOrder();
  const wip = useWipForDetail(id);
  const row = wip.rows.find((w) => w.id === id) ?? null;
  const b = useBreakdown("WIP", row ? row.wipCode : null);

  if (!row) {
    return (
      <DetailFrame head="Work in progress">
        {wip.loading ? (
          <>
            <Skeletons n={3} h={96} pad="0" />
            <StateLine>Loading the full work-in-progress list. This can take a while on a direct link.</StateLine>
          </>
        ) : wip.denied ? (
          <StateCard icon={Lock} title="No access" sub="Your role can't read work in progress. Ask an admin." />
        ) : wip.failed ? (
          <StateCard icon={CloudOff} tone="bad" role="alert" title="Couldn't load this WIP item" sub={wip.error || "The inventory service didn't answer."} btn="Try again" onTap={wip.refresh} />
        ) : (
          <StateCard icon={PackageOpen} title="No longer in work in progress" sub="This WIP item has no stock now. It may have moved on to the next department." />
        )}
      </DetailFrame>
    );
  }

  const neg = row.totalQty < 0;
  const age = wipAge(row);
  const at = ageTone(age);
  const badges: BadgeSpec[] = [...(neg ? [{ l: "Negative qty", tone: "bad" as const }] : []), ...(age != null ? [{ l: `${ageLabel(age)} old`, tone: at }] : [])];
  const gate = b.data ? null : <BreakdownGate b={b} />;
  const lots = (b.data?.lots ?? []).filter((l): l is WipLot => l.kind === "WIP_LOT");
  const moves: StockMovement[] = [...(b.data?.movements ?? [])].sort(newestFirst);
  const dept = deptLabel(row.completedBy);

  return (
    <DetailFrame head="Work in progress">
      <Hero code={row.wipCode || "—"} badges={badges} title={wipTitle(row)} sub={[row.wipType, row.category ? titleCase(row.category) : "", dept].filter(Boolean).join(" · ")} />
      {neg ? (
        <Notice tone="bad">
          {`Negative quantity is valid here. A downstream department completed ${q2(Math.abs(row.totalQty))} before the upstream department scanned theirs. It evens out once the earlier step is scanned.`}
        </Notice>
      ) : null}
      <Tiles
        tiles={[
          { l: "Total qty", v: `${plainQty(row.totalQty)} pcs`, c: neg ? X.bad : X.ink },
          { l: "Department", v: dept },
          { l: "Source POs", v: String(row.sources.length) },
          { l: "Oldest age", v: ageLabel(age), c: at === "neu" ? X.ink : TONE[at].c },
        ]}
      />

      <Label t="SOURCE PRODUCTION ORDERS" r={String(row.sources.length)} />
      {row.sources.length ? (
        row.sources.map((s, i) => {
          const st = ageTone(s.ageDays);
          return (
            <DocCard
              key={`${s.poCode}-${s.jobCardId}-${i}`}
              code={s.poCode || "—"}
              date={ageLabel(s.ageDays)}
              title={`${plainQty(s.quantity)} pcs`}
              sub={[s.completedDate ? `Completed ${dateLabel(s.completedDate)}` : "", s.jobCardId ? `Job card ${s.jobCardId.slice(0, 8)}` : ""].filter(Boolean).join(" · ") || undefined}
              rail={s.quantity < 0 ? X.bad : st === "neu" ? X.chev : TONE[st].c}
              onClick={open.can && s.poCode ? () => void open.open(s.poCode, s.jobCardId) : undefined}
              busy={open.busy === s.poCode}
            />
          );
        })
      ) : (
        <StateLine>No source production orders.</StateLine>
      )}
      {open.err ? <StateLine tone="bad">{open.err}</StateLine> : null}

      <ServerNotices b={b} />
      {gate ?? (
        <>
          <Label t="JOB CARDS" r="Produced this WIP" />
          {lots.length ? (
            lots.map((l) => (
              <DocCard
                key={l.id}
                code={l.productionOrderNo || "—"}
                st={l.status ? titleCase(l.status) : undefined}
                tone={/COMPLETED|TRANSFERRED/i.test(l.status ?? "") ? "ok" : "neu"}
                date={l.completedDate ? dateLabel(l.completedDate) : ageLabel(l.ageDays)}
                title={`${plainQty(l.qty)} pcs · ${l.department ? deptLabel(l.department) : "—"}`}
                sub={[
                  l.jobCardNo ? `Step ${deptLabel(l.jobCardNo)}` : "",
                  l.salesOrderNo ?? "",
                  l.laborMinutes != null ? `${q2(l.laborMinutes)} min logged` : "",
                ].filter(Boolean).join(" · ") || undefined}
              />
            ))
          ) : (
            <StateLine>No job cards have produced this WIP item.</StateLine>
          )}

          <Label t="MOVEMENT HISTORY" />
          {moves.length ? (
            moves.map((m) => (
              <DocCard
                key={m.id}
                code={m.department || m.docNo || "—"}
                st="Minutes"
                tone="info"
                date={dateLabel(m.date)}
                title={`${q2(m.qty)} min`}
                sub={[m.takenByName ?? "", m.productionOrderNo ?? "", m.notes ?? ""].filter(Boolean).join(" · ") || undefined}
                rail={X.info}
              />
            ))
          ) : (
            <StateLine>No movements recorded.</StateLine>
          )}
          <Notice tone="info">Minute entries are labour time logged on job cards. They aren't counted as pieces.</Notice>
        </>
      )}
    </DetailFrame>
  );
}
