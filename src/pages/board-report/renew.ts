// The newest figures for a Board Report, collected while the kept report is on the screen.
import { BOARD_PARTS, type BoardReport } from "@/lib/board-report";
import { responseErrorMessage } from "@/lib/response-error";

export type BoardPayload = BoardReport & { canEditNotes?: boolean; cached?: boolean; old?: boolean };
type Answer = { success?: boolean; data?: BoardPayload; error?: string; building?: boolean; none?: boolean };

const POLL_MS = 5000;
const GIVE_UP_MS = 4 * 60_000;
/** Requests at a time: some of these figures take seconds, and the rest of the ERP is being used meanwhile. */
const AT_ONCE = 3;

async function ask(month: string, how: string): Promise<Answer> {
  const res = await fetch(`/api/reports/board?month=${month}${how}`);
  if (!res.ok) throw new Error(await responseErrorMessage(res, "The board report could not be loaded"));
  const json = (await res.json()) as Answer;
  if (!json.success) throw new Error(json.error || "The board report could not be loaded");
  return json;
}

/** The report as it was last built; null = this month has none yet. */
export const keptReport = async (month: string): Promise<BoardPayload | null> => (await ask(month, "&kept=1")).data ?? null;

const pause = (ms: number): Promise<void> => new Promise((done) => {
  // eslint-disable-next-line no-restricted-syntax -- plain module, not a component; ends by itself
  setTimeout(done, ms);
});

/** Brings every part up to date, builds the report from them and waits for it. `before` = the report on the screen.
 *  Someone who leaves the page finds the new report on coming back: only the waiting stops. */
export async function newestReport(month: string, before: string | null, alive: () => boolean, wait = pause): Promise<BoardPayload | null> {
  const left = [...BOARD_PARTS];
  const collect = async () => {
    for (let part = left.shift(); part; part = left.shift()) {
      // A part that cannot be brought up to date leaves its last copy: the report still gets built.
      await fetch(`/api/reports/board/part?month=${month}&part=${part}`).then((r) => r.text()).catch(() => "");
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, collect));

  const until = Date.now() + GIVE_UP_MS;
  let answer = await ask(month, "&rebuild=1");
  while (answer.building) {
    if (Date.now() > until) throw new Error("The report is taking unusually long. Press Refresh to try again.");
    await wait(POLL_MS);
    if (!alive()) return null;
    answer = await ask(month, "&poll=1");
  }
  // The last report again, or none: the build did not finish.
  if (!answer.data || answer.data.generatedAt === before) throw new Error("The newest figures could not be collected. Press Refresh to try again.");
  return answer.data;
}
