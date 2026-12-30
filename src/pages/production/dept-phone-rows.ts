// What a supervisor asks of a department's job cards on a phone: what is late, what is due today, what is on hold.
export type DeptBucket = "late" | "today" | "hold" | "all" | "done";

type Card = { status: string; poStatus: string; dueDate: string };

const FINISHED = new Set(["COMPLETED", "TRANSFERRED"]);
const DONE = new Set([...FINISHED, "CANCELLED"]);

export const isOpenCard = (c: Card): boolean => !DONE.has(c.status) && c.poStatus !== "CANCELLED";

/** Whole days between two yyyy-mm-dd dates. */
const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** An order on hold is not late work: it waits for someone else. */
export function inBucket(c: Card, bucket: DeptBucket, today: string): boolean {
  if (bucket === "done") return FINISHED.has(c.status) && c.poStatus !== "CANCELLED";
  if (!isOpenCard(c)) return false;
  const held = c.poStatus === "ON_HOLD";
  const due = c.dueDate.slice(0, 10);
  if (bucket === "hold") return held;
  if (bucket === "late") return !held && !!due && due < today;
  if (bucket === "today") return !held && due === today;
  return true;
}

export function dueWords(dueDate: string, today: string, fmt: (iso: string) => string): string {
  const due = dueDate.slice(0, 10);
  if (!due) return "No due date";
  if (due === today) return "Due today";
  if (due < today) {
    const n = daysBetween(due, today);
    return `${n} day${n === 1 ? "" : "s"} late`;
  }
  return `Due ${fmt(due)}`;
}

/** Oldest due date first; a card with no date goes last. */
export const byDue = (a: Card, b: Card): number => (a.dueDate || "9999").localeCompare(b.dueDate || "9999");

/** Newest finish first. */
export const byDone = (a: { completedDate: string }, b: { completedDate: string }): number => b.completedDate.localeCompare(a.completedDate);

/** What the computer shows as "3/8": some pieces of the job are scanned, not all. */
export function scanWords(c: { piecesTotal: number; piecesDone: number; completedDate: string }): string {
  return c.piecesTotal > 1 && c.piecesDone > 0 && c.piecesDone < c.piecesTotal && !c.completedDate ? `${c.piecesDone} of ${c.piecesTotal} pieces scanned` : "";
}

type CardEvent = { eventType: string; payload: unknown; ts: string };

/** What a finished card was before it was finished, from its history (newest first): the status to give back,
 *  and whether finishing it also wrote the completion date. Null when the history does not say. */
export function beforeDone(events: readonly CardEvent[]): { status: string; dateWasSet: boolean } | null {
  for (const e of events) {
    const { from, to } = (e.payload ?? {}) as { from?: unknown; to?: unknown };
    if (e.eventType !== "STATUS_CHANGED" || typeof from !== "string" || typeof to !== "string") continue;
    if (!FINISHED.has(to) || FINISHED.has(from)) continue;
    const at = Date.parse(e.ts);
    return { status: from, dateWasSet: events.some((x) => x.eventType === "COMPLETED_DATE_SET" && Math.abs(Date.parse(x.ts) - at) < 5000) };
  }
  return null;
}
