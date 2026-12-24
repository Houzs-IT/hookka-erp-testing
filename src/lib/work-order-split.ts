// One big pick can become several production orders, each with at most `size`
// pieces, so that several groups can work at the same time.
export function splitLines<T extends { qty?: number }>(lines: T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) return [lines];
  const out: T[][] = [];
  let part: T[] = [], room = size;
  for (const line of lines) {
    let left = line.qty ?? 0;
    while (left > 0) {
      const take = Math.min(left, room);
      part.push({ ...line, qty: take });
      left -= take;
      room -= take;
      if (room === 0) { out.push(part); part = []; room = size; }
    }
  }
  if (part.length) out.push(part);
  return out;
}
