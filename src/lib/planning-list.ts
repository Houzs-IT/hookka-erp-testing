// ===========================================================================
// The production orders as Planning asks for them (computer and phone):
//   GET /api/production-orders?…&planning=<part>
// A part is what one tab draws, and nothing more:
//   load     every department's minutes: Capacity Overview and Capacity Loading
//   people   one department's job cards with who and what (?dept=): its drill-down
//   tracker  the Master Tracker's rows
// An order travels as [cards, …its fields], a card as […its fields]: the names cost
// more than the values (39,000 cards). packOrders runs on the server, unpackOrders in
// the browser, both by the lists below.
//
// Saved copies outlive a release, and open tabs keep asking: a list may only GROW, at
// its end. Another order of fields needs another part name (tests/planning-list.test.mjs).
// ===========================================================================

type Row = Record<string, unknown>;

export const PLANNING_PARTS = {
  load: {
    order: ["status", "itemCategory"],
    card: ["departmentCode", "status", "dueDate", "completedDate", "estMinutes", "wipQty"],
  },
  people: {
    order: ["status", "itemCategory", "id", "poNo", "productCode", "productName", "customerName"],
    card: ["departmentCode", "status", "dueDate", "completedDate", "estMinutes", "wipQty", "id", "wipLabel", "pic1Id", "pic1Name", "pic2Id", "pic2Name"],
  },
  tracker: {
    order: [
      "status", "itemCategory", "id", "poNo", "productCode", "productName", "customerName",
      "salesOrderId", "salesOrderNo", "companySOId", "customerPOId", "customerState", "sizeLabel", "fabricCode",
      "gapInches", "divanHeightInches", "legHeightInches", "specialOrder", "targetEndDate", "hookkaExpectedDD",
      "currentDepartment", "progress",
    ],
    card: ["departmentCode", "status", "dueDate", "completedDate", "id"],
  },
} as const;
export type PlanningPart = keyof typeof PLANNING_PARTS;

/** Written as their number; any other word travels as it is. Grows at its end only. */
export const PLANNING_WORDS = [
  "FAB_CUT", "FAB_SEW", "WOOD_CUT", "FOAM_CUTTING", "FOAM", "FIBRE", "FRAMING", "WEBBING", "UPHOLSTERY", "PACKING",
  "WAITING", "IN_PROGRESS", "PAUSED", "BLOCKED", "COMPLETED", "TRANSFERRED",
];
const numberOf = new Map(PLANNING_WORDS.map((w, i) => [w, i]));
const CODED = new Set(["departmentCode", "status"]);

export const planningPart = (asked: string | undefined): PlanningPart | null =>
  Object.keys(PLANNING_PARTS).includes(asked ?? "") ? (asked as PlanningPart) : null;

/** `dept` belongs to `people`: without it that part holds every department's cards. */
export const planningListUrl = (part: PlanningPart, dept?: string | null): string =>
  `/api/production-orders?fields=minimal&include=jobCards-lite&excludeCompleted=true&planning=${part}${dept ? `&dept=${encodeURIComponent(dept)}` : ""}`;

const isFinished = (card: Row) => card.status === "COMPLETED" || card.status === "TRANSFERRED";

export function packOrder(part: PlanningPart, order: { jobCards: object[] }, dept?: string | null): unknown[] {
  const fields = PLANNING_PARTS[part];
  const cards: unknown[][] = [];
  for (const card of order.jobCards as Row[]) {
    if (dept && card.departmentCode !== dept) continue;
    const done = isFinished(card);
    // No minutes are ever counted for these two.
    if (part !== "tracker" && (card.status === "CANCELLED" || (done && !card.completedDate))) continue;
    // Finished work is read by the day it was finished, open work by the day it is due.
    const unread = !done ? "completedDate" : card.completedDate ? "dueDate" : "";
    cards.push(fields.card.map((f) => {
      if (f === unread) return 0;
      const v = card[f] ?? null;
      return CODED.has(f) ? numberOf.get(v as string) ?? v : v;
    }));
  }
  // Without work an order counts nowhere but in the tracker.
  if (cards.length === 0 && part !== "tracker") return [cards];
  return [cards, ...fields.order.map((f) => (order as Row)[f] ?? null)];
}

function unpack(fields: readonly string[], values: unknown[], coded: boolean): Row {
  const out: Row = {};
  fields.forEach((f, i) => {
    const v = values[i] ?? null;
    if (f === "dueDate") out[f] = v || "";
    else if (f === "completedDate") out[f] = v || null;
    else out[f] = coded && typeof v === "number" && CODED.has(f) ? PLANNING_WORDS[v] : v;
  });
  return out;
}

/** The orders of a reply as the page reads them. */
export function unpackOrders<O>(part: PlanningPart, rows: unknown): O[] {
  if (!Array.isArray(rows)) return [];
  const fields = PLANNING_PARTS[part];
  return rows.map((row: unknown[]) => ({
    ...unpack(fields.order, row.slice(1), false),
    jobCards: (row[0] as unknown[][]).map((card) => unpack(fields.card, card, true)),
  }) as O);
}
