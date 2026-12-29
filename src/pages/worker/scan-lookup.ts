// Asks the server which cards a sticker, a barcode or a typed number means.
import { z } from "zod";
import { deriveBarcodeToken } from "@/lib/job-card-id";
import { LostAnswer, whyLost } from "./lost";
import { readPhoneDay, type Order, type PhoneDay, type WipOption } from "./scan-types";

// Worker-scoped, gated by X-Worker-Token. Unknown fields pass: only what the
// page cannot do without is checked, so an answer with one odd card still shows.
const Envelope = z.object({
  success: z.boolean(),
  data: z.array(z.object({ id: z.string(), poNo: z.string(), jobCards: z.array(z.unknown()) }).passthrough()).optional(),
}).passthrough();

type Get = (url: string) => Promise<Response>;

const TRY_AGAIN_MS = 1_000;

/** A question that got lost on the way (weak wifi) is asked once more, before the worker is told. */
async function askTwice(get: Get, url: string): Promise<Response> {
  try {
    return await get(url);
  } catch (e) {
    const why = whyLost(e);
    if (why !== "slow" && why !== "line") throw e;
    // eslint-disable-next-line no-restricted-syntax -- plain module, not a component; a single short wait
    if (why === "line") await new Promise((go) => setTimeout(go, TRY_AGAIN_MS));
    return get(url);
  }
}

/**
 * The cards behind `term`, and what the server says about the worker's day.
 *
 * A card id or the 10-digit code of a schedule line is one card. An order
 * number is every card of the order, or only those of `dept`: the worker then
 * picks, nothing is picked for them (a Divan scan once finished the headboard).
 * An order whose number was changed after printing comes back alone under its new
 * number and counts too, except for a barcode (`exact`), which is one card only.
 *
 * Throws when there was no answer (no internet, signed out, server trouble):
 * that is not the same as "this sticker does not exist".
 */
export async function findCards(get: Get, term: string, dept?: string, exact = false): Promise<{ cards: WipOption[]; day: PhoneDay }> {
  const qs = new URLSearchParams({ q: term });
  if (dept) qs.set("dept", dept);
  const res = await askTwice(get, `/api/worker/scan-lookup?${qs.toString()}`);
  if ([401, 403, 429].includes(res.status) || res.status >= 500) throw new LostAnswer(res.status);
  if (!res.ok) return { cards: [], day: {} };
  const answer = Envelope.safeParse(await res.json().catch(() => null));
  if (!answer.success) throw new LostAnswer(502);
  const orders = (answer.data.data ?? []) as unknown as Order[];
  const day = readPhoneDay(answer.data);
  const option = (order: Order, jobCard: Order["jobCards"][number]): WipOption => ({ order, jobCard, outsource: day.outsource });
  // The stored id (a sticker's op=<id>) or the short code of the schedule,
  // worked out again from the card's id and department.
  for (const o of orders) {
    const card = o.jobCards.find((j) => j.id === term || deriveBarcodeToken(j.id, j.departmentCode) === term);
    if (card) return { cards: [option(o, card)], day };
  }
  const want = dept?.toUpperCase();
  const named = orders.filter((o) => o.poNo.toLowerCase() === term.toLowerCase() || o.id === term);
  const same = named.length > 0 || exact || orders.length !== 1 ? named : orders;
  return {
    cards: same.flatMap((o) => o.jobCards.filter((j) => !want || j.departmentCode.toUpperCase() === want).map((j) => option(o, j))),
    day,
  };
}
