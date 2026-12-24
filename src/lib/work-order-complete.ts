// Reporting finished pieces of a production order, on the phone and in the
// office. The server answers in time and hands back what it did not reach
// (`more`); this sends the rest until it is done, so nobody types it again.
import type { WorkerWorkOrderComplete } from "./work-order-types";

type Lines = { lineNo: number; qty: number }[];
export type CompleteAnswer = { data?: WorkerWorkOrderComplete; error?: string };
export type CompleteTotal = { completed: number; refused: WorkerWorkOrderComplete["refused"]; error: string; left: Lines };

/** One id per exact count: a retry after a lost answer is not counted twice. */
export type RequestIds = Map<string, string>;

export async function completeInRounds(
  lines: Lines,
  scope: string,
  ids: RequestIds,
  send: (lines: Lines, requestId: string) => Promise<CompleteAnswer>,
  onProgress?: (completed: number) => void,
): Promise<CompleteTotal> {
  const out: CompleteTotal = { completed: 0, refused: [], error: "", left: lines };
  while (out.left.length > 0) {
    const key = `${scope}|${JSON.stringify(out.left)}`;
    if (!ids.has(key)) ids.set(key, crypto.randomUUID());
    const j = await send(out.left, ids.get(key)!);
    if (!j.data) { out.error = j.error ?? ""; return out; }
    ids.delete(key);
    out.completed += j.data.completed;
    out.refused.push(...j.data.refused);
    onProgress?.(out.completed);
    const rest = j.data.more ? j.data.remaining ?? [] : [];
    const sum = (l: Lines) => l.reduce((n, x) => n + x.qty, 0);
    // A round that got nowhere would be repeated for ever.
    if (rest.length > 0 && sum(rest) >= sum(out.left)) { out.left = rest; out.error = "Some pieces could not be saved. Please try again."; return out; }
    out.left = rest;
  }
  return out;
}
