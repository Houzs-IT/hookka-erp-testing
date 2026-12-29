// ===========================================================================
// Planning — whose work: days → departments → workers → job cards, for the
// work finished on a day and for the work still waiting. The numbers come from
// src/lib/planning-work.ts, the same as the computer's Planning page.
// ===========================================================================
import { useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { UNASSIGNED, byDepartment, byWorker, finishedByDay, finishedWork, ofWorker, sumMinutes, waitingWork } from "@/lib/planning-work";
import { usePlanningList } from "@/lib/use-planning-list";
import { Sheet } from "../../components";
import { M } from "../../theme";
import { PLAN_DEPARTMENTS, ROLLING_WINDOW_DAYS, hoursLabel, recentWorkingDays, type LoadOrder, type PlanOrder } from "../../lib/planning-capacity";
import { longDate, shortDate } from "../../lib/planning-schedule";
import { DL, SHADOW_MENU, SHADOW_SECTION } from "../delivery/ui-tokens";
import { ErrorState, InlineSpinner } from "./ui";

export type WorkLevel =
  | { of: "days" }
  /** Finished on `date`, or (no date) waiting: due on or before `to`. */
  | { of: "work"; date?: string; to?: string; toLabel?: string; dept?: string; worker?: { id: string; name: string } };

const deptName = (code: string, names?: Record<string, string>) => names?.[code] ?? PLAN_DEPARTMENTS.find((d) => d.code === code)?.name ?? code;
const jobs = (n: number) => `${n} job card${n === 1 ? "" : "s"}`;

type Row = { key: string; title: string; sub?: string; minutes: number; onClick?: () => void };

export function WorkDrill({
  start,
  orders,
  holidays,
  deptNames,
  onOpenOrder,
}: {
  start: WorkLevel;
  /** Days and departments; from a department down its own cards are asked for. */
  orders: LoadOrder[];
  holidays: Set<string>;
  deptNames?: Record<string, string>;
  onOpenOrder: (orderId: string) => void;
}) {
  const [stack, setStack] = useState<WorkLevel[]>([start]);
  const level = stack[stack.length - 1];
  const push = (l: WorkLevel) => setStack((s) => [...s, l]);
  const inDept = level.of === "work" ? level.dept : undefined;
  const { orders: deptOrders, hasData, loading, refresh } = usePlanningList<PlanOrder>("people", !!inDept, inDept);
  const waiting = !!inDept && !hasData;

  const { title, rows, empty } = useMemo((): { title: string; rows: Row[]; empty: string } => {
    if (level.of === "days") {
      const byDay = [...finishedByDay(orders, recentWorkingDays(ROLLING_WINDOW_DAYS, holidays))].reverse();
      return {
        title: `Finished, last ${ROLLING_WINDOW_DAYS} working days`,
        empty: "No finished work.",
        rows: byDay.map(([date, minutes]) => ({ key: date, title: longDate(date), minutes, onClick: () => push({ of: "work", date }) })),
      };
    }
    const { date, to = "", dept, worker } = level;
    const when = date ? `finished ${longDate(date)}` : `waiting, ${level.toLabel ?? longDate(to)}`;
    const empty = date ? "No finished work on this day." : "No work waiting.";
    if (!dept) {
      const work = date ? finishedWork(orders, date, date) : waitingWork(orders, to);
      const cells = [...byDepartment(work)].sort((a, b) => b[1].total - a[1].total);
      return {
        title: `All departments, ${when}`,
        empty,
        rows: cells.map(([code, c]) => ({
          key: code,
          title: deptName(code, deptNames),
          sub: `Sofa ${hoursLabel(c.sofa)} · Bedframe ${hoursLabel(c.bf)}`,
          minutes: c.total,
          onClick: () => push({ ...level, dept: code }),
        })),
      };
    }
    const work = date ? finishedWork(deptOrders, date, date, dept) : waitingWork(deptOrders, to, dept);
    if (!worker) {
      const total = sumMinutes(work);
      return {
        title: `${deptName(dept, deptNames)}, ${when}`,
        empty,
        rows: byWorker(work).map((w) => ({
          key: w.workerId,
          title: w.workerId === UNASSIGNED ? "Nobody assigned" : w.workerName || "No name",
          sub: `${jobs(w.jcCount)}${total > 0 ? ` · ${Math.round((w.totalMinutes / total) * 100)}% of the department` : ""}`,
          minutes: w.totalMinutes,
          onClick: () => push({ ...level, worker: { id: w.workerId, name: w.workerId === UNASSIGNED ? "Nobody assigned" : w.workerName || "No name" } }),
        })),
      };
    }
    const cards = ofWorker(work, worker.id).sort((a, b) => (date ? 0 : (a.jc.dueDate ?? "").localeCompare(b.jc.dueDate ?? "")) || b.minutes - a.minutes);
    return {
      title: `${worker.name}, ${when}`,
      empty,
      rows: cards.map(({ order, jc, minutes }, i) => {
        const other = jc.pic1Id && jc.pic2Id ? (jc.pic1Id === worker.id ? jc.pic2Name : jc.pic1Name) : "";
        return {
          key: jc.id ?? String(i),
          title: [order.poNo, jc.wipLabel].filter(Boolean).join(" · "),
          sub: [date ? "" : `Due ${shortDate(jc.dueDate ?? "")}`, order.productName || order.productCode, order.customerName, other ? `with ${other}` : ""].filter(Boolean).join(" · "),
          minutes,
          onClick: () => onOpenOrder(order.id),
        };
      }),
    };
  }, [level, orders, deptOrders, holidays, deptNames, onOpenOrder]);

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 6, minHeight: 44, padding: "0 4px" }}>
        {stack.length > 1 ? (
          <button type="button" onClick={() => setStack((s) => s.slice(0, -1))} aria-label="Back" style={{ flex: "none", width: 44, height: 44, marginLeft: -14, border: "none", background: "none", padding: 0, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", color: M.taupe }}>
            <ChevronLeft size={20} strokeWidth={2} />
          </button>
        ) : null}
        <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 700, color: M.raisin }}>{title}</span>
        <span style={{ flex: "none", fontSize: 13, fontWeight: 700, color: M.raisin, fontVariantNumeric: "tabular-nums" }}>{level.of === "work" && !level.worker && !waiting ? hoursLabel(rows.reduce((s, r) => s + r.minutes, 0)) : ""}</span>
      </div>
      {waiting ? (
        loading ? <InlineSpinner label="Loading…" /> : <ErrorState title="Could not load the job cards" text="The production orders could not be read." onRetry={refresh} />
      ) : rows.length === 0 ? (
        <div style={{ background: M.card, borderRadius: 14, padding: 18, textAlign: "center", fontSize: 13, color: M.ink, boxShadow: SHADOW_MENU }}>{empty}</div>
      ) : (
        <div style={{ background: M.card, borderRadius: 14, overflow: "hidden", boxShadow: SHADOW_SECTION }}>
          {rows.map((r, i) => (
            <button
              key={r.key}
              type="button"
              onClick={r.onClick}
              style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, minHeight: 52, padding: "8px 14px", background: "none", border: "none", boxShadow: i ? `inset 0 1px 0 ${DL.track}` : "none", fontFamily: "inherit", cursor: "pointer", textAlign: "left" }}
            >
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "block", fontSize: 13.5, fontWeight: 700, color: M.raisin, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{r.title}</span>
                {r.sub ? <span style={{ display: "block", fontSize: 12, color: M.ink, marginTop: 2, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{r.sub}</span> : null}
              </span>
              <span style={{ flex: "none", fontSize: 13, fontWeight: 700, color: M.raisin, fontVariantNumeric: "tabular-nums" }}>{hoursLabel(r.minutes)}</span>
              <ChevronRight size={16} strokeWidth={1.9} color={DL.icon} aria-hidden />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function WorkSheet({ start, onClose, ...rest }: { start: WorkLevel | null; onClose: () => void } & Omit<Parameters<typeof WorkDrill>[0], "start">) {
  return (
    <Sheet open={!!start} onClose={onClose} title="Work by worker" bare>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "10px 16px 0" }}>
        <div style={{ fontSize: 16, fontWeight: 700, color: M.raisin }}>Work by worker</div>
        <button type="button" onClick={onClose} aria-label="Close" style={{ flex: "none", background: "none", border: "none", width: 44, height: 44, marginRight: -10, padding: 0, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", color: M.ink }}>
          <X size={20} strokeWidth={1.75} />
        </button>
      </div>
      <div style={{ padding: "0 16px 28px" }}>{start ? <WorkDrill start={start} {...rest} /> : null}</div>
    </Sheet>
  );
}
