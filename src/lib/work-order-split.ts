// One big pick can become several production orders, each with at most `size`
// pieces, so that several groups can work at the same time. Never more than the
// server takes for one order: a full department is over a thousand pieces.
import { MAX_REQUEST_LINES, MAX_WORK_ORDER_CARDS } from "./work-order-code";

/** What one line still has to make for the orders due up to `day` (all when
 *  empty). Making that many reaches exactly those orders: the earliest are
 *  always served first. An order without a date counts only in "all". */
export function toMakeUpTo(row: { toMakeQty: number; orders: { due: string | null; qty: number; status: string; covered: boolean }[] }, day: string): number {
  if (!day) return row.toMakeQty;
  return row.orders.reduce((n, o) => n + (o.status === "OPEN" && !o.covered && o.due && o.due <= day ? o.qty : 0), 0);
}

/** Shares lines between people: a line marked `into: 3` goes a third to each of
 *  three groups, a line without it stays whole in the first. */
export function shareLines<T extends { qty?: number }>(lines: { line: T; into: number }[]): T[][] {
  const groups: T[][] = [];
  for (const { line, into } of lines) {
    const qty = line.qty ?? 0, n = Math.max(1, Math.min(into, qty));
    for (let i = 0; i < n; i++) (groups[i] ??= []).push({ ...line, qty: Math.floor(qty / n) + (i < qty % n ? 1 : 0) });
  }
  return groups;
}

/** After sharing and splitting: of each need line, the first parts take what
 *  the orders wait for and only the rest is told to go to stock. */
export function spreadStock<T extends { needKey?: string; qty?: number; stockQty?: number }>(whole: T[]) {
  const orders = new Map(whole.flatMap((l) => (l.needKey ? [[l.needKey, (l.qty ?? 0) - (l.stockQty ?? 0)] as const] : [])));
  return (done: T[][], part: T[]): T[][] => [...done, part.map((l) => {
    if (!l.needKey) return l;
    const left = orders.get(l.needKey) ?? 0, take = Math.min(left, l.qty ?? 0);
    orders.set(l.needKey, left - take);
    return { ...l, stockQty: (l.qty ?? 0) - take };
  })];
}

export function splitLines<T extends { qty?: number }>(lines: T[], size: number): T[][] {
  const most = Number.isInteger(size) && size > 0 ? Math.min(size, MAX_WORK_ORDER_CARDS) : MAX_WORK_ORDER_CARDS;
  const out: T[][] = [];
  let part: T[] = [], room = most;
  for (const line of lines) {
    let left = line.qty ?? 0;
    while (left > 0) {
      const take = Math.min(left, room);
      part.push({ ...line, qty: take });
      left -= take;
      room -= take;
      if (room === 0 || part.length === MAX_REQUEST_LINES) { out.push(part); part = []; room = most; }
    }
  }
  if (part.length) out.push(part);
  return out;
}
