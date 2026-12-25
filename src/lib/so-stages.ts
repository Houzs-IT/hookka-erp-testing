/**
 * Lifecycle position of a sales order (Sales Orders v4, owner 2026-10-27).
 * The seven stages follow the server's VALID_TRANSITIONS order; CONFIRMED (a
 * brief checkpoint), ON_HOLD, CANCELLED and anything unknown sit outside them
 * and get null, so screens hide the bar. This is the order's place in the
 * status lifecycle, NOT production progress, and it never touches the status.
 * One rule for both ends: the phone card bar and the desktop journey header
 * read THIS file.
 */
export const SO_STAGES = ["DRAFT", "IN_PRODUCTION", "READY_TO_SHIP", "SHIPPED", "DELIVERED", "INVOICED", "CLOSED"] as const;

export function soStage(status: string): { n: number; total: number } | null {
  const i = SO_STAGES.indexOf(String(status).toUpperCase() as (typeof SO_STAGES)[number]);
  return i < 0 ? null : { n: i + 1, total: SO_STAGES.length };
}
