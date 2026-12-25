// What a supervisor asks of a department's job cards on a phone: what is late, what is due today, what is on hold.
export type DeptBucket = "late" | "today" | "hold" | "all";

type Card = { status: string; poStatus: string; dueDate: string };

const DONE = new Set(["COMPLETED", "TRANSFERRED", "CANCELLED"]);

export const isOpenCard = (c: Card): boolean => !DONE.has(c.status) && c.poStatus !== "CANCELLED";

/** Whole days between two yyyy-mm-dd dates. */
const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** An order on hold is not late work: it waits for someone else. */
export function inBucket(c: Card, bucket: DeptBucket, today: string): boolean {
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
