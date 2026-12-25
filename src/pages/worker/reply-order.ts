// The same address can be asked again before the first answer is in (quick scans,
// a clock-in right after opening, another date range) and the answers can arrive
// in the other order. Number the questions, so an old answer never replaces a
// newer one on the screen.
export type ReplyOrder = { asked: number; shown: number };

export const replyOrder = (): ReplyOrder => ({ asked: 0, shown: 0 });

/** Call it before the request and keep the number until the answer is in. */
export const ask = (o: ReplyOrder): number => ++o.asked;

/** Same question every time: take the answer unless a later one is on the screen. */
export function takeUnlessOlder(o: ReplyOrder, n: number): boolean {
  if (n < o.shown) return false;
  o.shown = n;
  return true;
}

/** The question can change (dates, department): only the last one fits the screen. */
export const isLastAsked = (o: ReplyOrder, n: number): boolean => n === o.asked;
