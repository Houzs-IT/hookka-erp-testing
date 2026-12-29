// The department's count on the Scan screen goes up after a scan (owner
// 2026-12-27). Every place that hears "saved" says so here, and the card asks for
// its figures again: saves that follow each other closely make one question.

export const COUNT_PATH = "/api/worker/dept-completed";
/** Quiet time after a save before the question, and the longest a run of saves holds it back. */
export const GATHER_MS = 1_500;
export const GATHER_MAX_MS = 5_000;

const cards = new Set<() => void>();
let savedAt: number | null = null;
let firstWaiting: number | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

/** The server has just answered that a scan is saved. */
export function countSaved(): void {
  // performance.now(), not the clock: a phone's clock can be changed under us.
  savedAt = performance.now();
  firstWaiting ??= savedAt;
  clearTimeout(timer);
  timer = setTimeout(() => {
    firstWaiting = null;
    for (const ask of cards) ask();
  }, Math.max(0, Math.min(GATHER_MS, firstWaiting + GATHER_MAX_MS - savedAt)));
}

/** The card: told when its figures are worth asking for. Returns the way to stop. */
export function onCountDue(ask: () => void): () => void {
  cards.add(ask);
  return () => void cards.delete(ask);
}

/** What to ask. After a save: with how long ago it was, so the server answers from
 *  a count made since (also when the card was off the screen at that moment). */
export function countUrl(): string {
  return savedAt === null ? COUNT_PATH : `${COUNT_PATH}?saved=${Math.round(performance.now() - savedAt)}`;
}
