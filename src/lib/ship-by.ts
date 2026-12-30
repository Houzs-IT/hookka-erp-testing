// "Ship by date": the words and the groups, for the computer's tab and the phone's.
// The pace itself comes from the server (src/api/lib/ship-runway.ts).
import { deptLabel } from "./status-labels";
import { formatDate } from "./utils";

export type Pace = "READY" | "ON_PACE" | "TIGHT" | "BEHIND" | "NO_DATE";
export interface RunwayPiece { poNo: string | null; productCode: string; currentDept: string | null; status: string }
export interface RunwayRow {
  soId: string; soNo: string; customer: string; dueDate: string | null;
  pieces: RunwayPiece[]; stepDue: string | null; dueInWorkdays: number | null;
  gateDept: string | null; pace: Pace;
}

export const PACE_WORDS: Record<Pace, string> = {
  BEHIND: "Behind", TIGHT: "Tight", ON_PACE: "On pace", NO_DATE: "No date", READY: "Ready",
};
export function whyLine(r: RunwayRow): string | null {
  if (r.pace !== "BEHIND" && r.pace !== "TIGHT") return null;
  const gate = r.gateDept ? deptLabel(r.gateDept) : "the floor";
  if (r.dueInWorkdays !== null && r.dueInWorkdays < 0) {
    const late = -r.dueInWorkdays;
    return `${late} working day${late === 1 ? "" : "s"} past the delivery date, still at ${gate}.`;
  }
  const by = r.stepDue ? formatDate(r.stepDue) : "";
  return r.pace === "BEHIND" ? `Still at ${gate}, which should be done by ${by}.` : `At ${gate}, to be done by ${by}.`;
}

function bucketOf(dueDate: string | null, today: string): string {
  if (!dueDate) return "nodate";
  if (dueDate < today) return "overdue";
  if (dueDate === today) return "today";
  const d = new Date(`${dueDate}T00:00:00`);
  const t = new Date(`${today}T00:00:00`);
  const endOfWeek = new Date(t); endOfWeek.setDate(t.getDate() + ((7 - t.getDay()) % 7)); // Sunday
  if (d <= endOfWeek) return "week";
  const endOfNext = new Date(endOfWeek); endOfNext.setDate(endOfWeek.getDate() + 7);
  if (d <= endOfNext) return "nextweek";
  return "later";
}

const BUCKETS: { key: string; title: string }[] = [
  { key: "overdue", title: "Past the delivery date" },
  { key: "today", title: "Due today" },
  { key: "week", title: "This week" },
  { key: "nextweek", title: "Next week" },
  { key: "later", title: "Later" },
  { key: "nodate", title: "No delivery date" },
];

/** The orders still to be made, by when they must ship. Ready ones wait on the Delivery page. */
export function byShipDate(rows: RunwayRow[], today: string): { key: string; title: string; rows: RunwayRow[] }[] {
  const groups = new Map<string, RunwayRow[]>(BUCKETS.map((b) => [b.key, []]));
  for (const r of rows) if (r.pace !== "READY") groups.get(bucketOf(r.dueDate, today))!.push(r);
  return BUCKETS.map((b) => ({ ...b, rows: groups.get(b.key)! })).filter((g) => g.rows.length > 0);
}

/** "2 at Framing", "Upholstery": where the open pieces are, and how many are done. */
export function piecePlaces(pieces: RunwayPiece[]): { done: number; places: string[] } {
  const open = pieces.filter((p) => !["COMPLETED", "TRANSFERRED", "CANCELLED"].includes(p.status.toUpperCase()));
  const at = new Map<string, number>();
  for (const p of open) {
    const k = p.currentDept ? deptLabel(p.currentDept) : "Not started";
    at.set(k, (at.get(k) ?? 0) + 1);
  }
  return { done: pieces.length - open.length, places: [...at].map(([dept, n]) => (n > 1 ? `${n} at ${dept}` : dept)) };
}
