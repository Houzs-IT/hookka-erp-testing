// Sends the scanned list ("Scan many") to be completed.
import type { BatchAnswer, BatchItem } from "./scan-batch";

/** At most this many stickers in one request (MAX_BATCH_STICKERS on the server). */
export const BATCH_MAX = 100;

export type Post = (input: string, init: RequestInit) => Promise<Response>;

/** Send every line without an answer. A line the server did not reach is sent
 *  again; sending a finished line twice finishes nothing twice. `notSent` =
 *  some line in this send got no new answer. */
export async function sendBatch(items: BatchItem[], post: Post): Promise<{ items: BatchItem[]; error: string; notSent: boolean }> {
  const answers = new Map<string, BatchAnswer>();
  let left = items.filter((x) => !x.answer?.ok);
  let error = "";
  while (left.length > 0) {
    try {
      const res = await post("/api/worker/work-order/complete", {
        method: "POST",
        body: JSON.stringify({ stickers: left.slice(0, BATCH_MAX).map(({ key, poId, route, body }) => ({ key, poId, route, body })) }),
      });
      const j = (await res.json()) as { success?: boolean; error?: string; data?: (BatchAnswer & { key: string })[] };
      if (!j.success || !j.data) {
        error = j.error ?? "";
        break;
      }
      const got = j.data.filter((a) => !a.notDone);
      if (got.length === 0) break;
      for (const a of got) answers.set(a.key, a);
      left = left.filter((x) => !answers.has(x.key));
    } catch {
      break;
    }
  }
  return {
    items: items.map((x) => (answers.has(x.key) ? { ...x, answer: answers.get(x.key) } : x)),
    error,
    notSent: left.length > 0,
  };
}
