// ===========================================================================
// Planning: whose work was finished on a day, and whose work is waiting.
// One calculation for the computer's Planning page and the phone's Planning
// screen; both read the same production-orders list and count it here.
// ===========================================================================
import { jcMinutesTotal } from "./job-card-minutes";

export type WorkCard = {
  id?: string;
  departmentCode: string;
  status: string;
  dueDate?: string | null;
  completedDate?: string | null;
  estMinutes?: number | null;
  actualMinutes?: number | null;
  wipLabel?: string | null;
  wipQty?: number | null;
  pic1Id?: string | null;
  pic1Name?: string | null;
  pic2Id?: string | null;
  pic2Name?: string | null;
};
export type WorkOrder = { status: string; itemCategory?: string | null; jobCards: WorkCard[] };
export type Work<O extends WorkOrder> = { order: O; jc: O["jobCards"][number]; minutes: number };

export type WorkerAgg = { workerId: string; workerName: string; totalMinutes: number; jcCount: number };
export type CategorySplit = { sofa: number; bf: number; other: number; total: number };

/** The stand-in worker for job cards with nobody on them. */
export const UNASSIGNED = "__unassigned__";

/** Job cards finished between two days (inclusive), in one department or all. Actual minutes, else the estimate. */
export function finishedWork<O extends WorkOrder>(orders: O[], from: string, to: string, deptCode?: string): Work<O>[] {
  const out: Work<O>[] = [];
  for (const order of orders) {
    for (const jc of order.jobCards) {
      if (jc.status !== "COMPLETED" && jc.status !== "TRANSFERRED") continue;
      if (!jc.completedDate || jc.completedDate < from || jc.completedDate > to) continue;
      if (deptCode && jc.departmentCode !== deptCode) continue;
      out.push({ order, jc, minutes: jcMinutesTotal(jc.actualMinutes ?? jc.estMinutes ?? 0, jc) });
    }
  }
  return out;
}

/** Open job cards due on or before a day (late ones included), in one department or all. Estimated minutes. */
export function waitingWork<O extends WorkOrder>(orders: O[], to: string, deptCode?: string): Work<O>[] {
  const out: Work<O>[] = [];
  for (const order of orders) {
    if (order.status !== "IN_PROGRESS" && order.status !== "PENDING") continue;
    for (const jc of order.jobCards) {
      if (jc.status === "COMPLETED" || jc.status === "CANCELLED" || jc.status === "TRANSFERRED") continue;
      if (!jc.dueDate || jc.dueDate > to) continue;
      if (deptCode && jc.departmentCode !== deptCode) continue;
      out.push({ order, jc, minutes: jcMinutesTotal(jc.estMinutes ?? 0, jc) });
    }
  }
  return out;
}

export const sumMinutes = (work: { minutes: number }[]): number => work.reduce((s, w) => s + w.minutes, 0);

/** Minutes finished on each of these days (oldest first); a day without work is 0. */
export function finishedByDay<O extends WorkOrder>(orders: O[], days: string[]): Map<string, number> {
  const m = new Map(days.map((d) => [d, 0]));
  if (days.length === 0) return m;
  for (const { jc, minutes } of finishedWork(orders, days[0], days[days.length - 1])) {
    const day = jc.completedDate as string;
    if (m.has(day)) m.set(day, (m.get(day) ?? 0) + minutes);
  }
  return m;
}

/** Minutes per department, split by sofa and bedframe. */
export function byDepartment<O extends WorkOrder>(work: Work<O>[]): Map<string, CategorySplit> {
  const m = new Map<string, CategorySplit>();
  for (const { order, jc, minutes } of work) {
    const cell = m.get(jc.departmentCode) ?? { sofa: 0, bf: 0, other: 0, total: 0 };
    if (order.itemCategory === "SOFA") cell.sofa += minutes;
    else if (order.itemCategory === "BEDFRAME") cell.bf += minutes;
    else cell.other += minutes;
    cell.total += minutes;
    m.set(jc.departmentCode, cell);
  }
  return m;
}

/** Minutes per worker, most first. Two people on one card share its minutes, so the workers add up to the department. */
export function byWorker<O extends WorkOrder>(work: Work<O>[]): WorkerAgg[] {
  const m = new Map<string, WorkerAgg>();
  const credit = (id: string, name: string, minutes: number) => {
    const cell = m.get(id) ?? { workerId: id, workerName: name, totalMinutes: 0, jcCount: 0 };
    cell.totalMinutes += minutes;
    cell.jcCount += 1;
    m.set(id, cell);
  };
  for (const { jc, minutes } of work) {
    const people = (jc.pic1Id ? 1 : 0) + (jc.pic2Id ? 1 : 0);
    if (people === 0) credit(UNASSIGNED, "(unassigned)", minutes);
    if (jc.pic1Id) credit(jc.pic1Id, jc.pic1Name || "", minutes / people);
    if (jc.pic2Id) credit(jc.pic2Id, jc.pic2Name || "", minutes / people);
  }
  return [...m.values()].sort((a, b) => b.totalMinutes - a.totalMinutes);
}

/** The cards of one worker (or of nobody). Each card shows its full minutes, also when two people share it. */
export function ofWorker<O extends WorkOrder>(work: Work<O>[], workerId: string): Work<O>[] {
  return work.filter(({ jc }) => (workerId === UNASSIGNED ? !jc.pic1Id && !jc.pic2Id : jc.pic1Id === workerId || jc.pic2Id === workerId));
}
