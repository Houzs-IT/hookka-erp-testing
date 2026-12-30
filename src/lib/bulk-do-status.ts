import { UNCLEAR_SAVE, humanizeError, isUnclearSave, serverWords } from "./humanize-error";

/** How many delivery orders one POST /api/delivery-orders/bulk-status may move. The browser
 *  gives up after 30 s, and the emails of one request share the 30 s it gets after its answer. */
export const DO_STATUS_BATCH = 5;

type Saved = { id: string; ok: boolean; status: number; error: string | null; invoiceHeld?: string };

/** Moves ticked delivery orders on: a few per request, one request at a time.
 *  held = why a delivered order has no invoice, when a price is missing. */
export async function saveDoStatuses(
  ids: string[],
  status: "LOADED" | "DELIVERED",
): Promise<{ succeededIds: string[]; failures: { id: string; error: string }[]; held: string[] }> {
  const succeededIds: string[] = [];
  const failures: { id: string; error: string }[] = [];
  const held: string[] = [];
  for (let at = 0; at < ids.length; at += DO_STATUS_BATCH) {
    const some = ids.slice(at, at + DO_STATUS_BATCH);
    try {
      const r = await fetch("/api/delivery-orders/bulk-status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: some, status }),
      });
      const body = (await r.json().catch(() => null)) as { error?: string; data?: { results: Saved[] } } | null;
      if (isUnclearSave(r.status, body !== null) || (r.ok && !body?.data)) throw new Error(UNCLEAR_SAVE);
      if (!body?.data) {
        failures.push(...some.map((id) => ({ id, error: serverWords(body?.error, r.status) })));
        continue;
      }
      for (const one of body.data.results) {
        if (one.ok) succeededIds.push(one.id);
        else failures.push({ id: one.id, error: serverWords(one.error, one.status) });
        if (one.invoiceHeld) held.push(one.invoiceHeld);
      }
    } catch (e) {
      // No clear answer: these may be saved, or still being saved. Nothing more goes out beside them.
      failures.push(...some.map((id) => ({ id, error: humanizeError(e) })));
      const error = "Not sent: the server did not answer clearly. Please try again.";
      failures.push(...ids.slice(at + DO_STATUS_BATCH).map((id) => ({ id, error })));
      break;
    }
  }
  return { succeededIds, failures, held };
}
