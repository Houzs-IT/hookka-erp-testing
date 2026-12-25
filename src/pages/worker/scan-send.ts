// Sends the scanned list ("Scan many") to be completed.
import { workerFetch } from "@/layouts/WorkerLayout";
import type { BatchAnswer, BatchItem } from "./scan-batch";

/** At most this many stickers in one request (MAX_BATCH_STICKERS on the server). */
export const BATCH_MAX = 100;

/** Send every line without an answer. A line the server did not reach is sent
 *  again; sending a finished line twice finishes nothing twice. Lines still
 *  without an answer at the end were not sent. */
export async function sendBatch(items: BatchItem[]): Promise<{ items: BatchItem[]; error: string }> {
  const answers = new Map<string, BatchAnswer>();
  let left = items.filter((x) => !x.answer?.ok);
  let error = "";
  while (left.length > 0) {
    try {
      const res = await workerFetch("/api/worker/work-order/complete", {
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
  return { items: items.map((x) => (answers.has(x.key) ? { ...x, answer: answers.get(x.key) } : x)), error };
}
