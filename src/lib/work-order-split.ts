// One big pick can become several production orders, each with at most `size`
// pieces, so that several groups can work at the same time. Never more than the
// server takes for one order: a full department is over a thousand pieces.
import { MAX_REQUEST_LINES, MAX_WORK_ORDER_CARDS } from "./work-order-code";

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
