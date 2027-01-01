// ---------------------------------------------------------------------------
// When each background job last did its work, and how many phone notices went out
// per day. Kept in KV next to background-run.ts, for the same reason: a write to
// kv_config would throw away the stored dashboard. Nothing here throws: a note
// that cannot be written must not fail the job it is about.
// ---------------------------------------------------------------------------
import { mytYmd } from "./on-time-delivery";

export type Job = "mail-in" | "ledger" | "backup" | "clock-reminder";

/** `at` = the last time it worked, null before the first time; `since` = when we began to look. */
export type JobNote = { at: string | null; since: string; facts?: Record<string, number> };

export type PushDay = { sent: number; failed: number };

const jobKey = (job: Job) => `job-note:${job}`;
const pushKey = (at: string) => `push-day:${mytYmd(at)}`;
const DAYS_3 = 3 * 86_400;

async function quietly(what: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (e) {
    console.warn(`[job-notes] ${what} not noted:`, e instanceof Error ? e.message : String(e));
  }
}

export async function noteJob(kv: KVNamespace | undefined, job: Job, facts?: Record<string, number>, at = new Date().toISOString()): Promise<void> {
  if (!kv) return;
  await quietly(job, () => kv.put(jobKey(job), JSON.stringify({ at, since: at, ...(facts ? { facts } : {}) })));
}

/** With no note yet, the time of this first look is kept: a job that never runs must not read "not measured" for ever. */
export async function readJob(kv: KVNamespace, job: Job, nowIso: string): Promise<JobNote> {
  const v = await kv.get<Partial<JobNote>>(jobKey(job), "json");
  if (v?.at || v?.since) return { at: v.at ?? null, since: v.since ?? v.at!, ...(v.facts ? { facts: v.facts } : {}) };
  const first: JobNote = { at: null, since: nowIso };
  await quietly(job, () => kv.put(jobKey(job), JSON.stringify(first)));
  return first;
}

const MAIL_IN_EVERY_MS = 10 * 60_000;
let mailInNoted = 0;

/** The mail fetch posts every mail of the last three days every few minutes: one note in ten minutes says enough. */
export async function noteMailIn(kv: KVNamespace | undefined, nowMs = Date.now()): Promise<void> {
  if (nowMs - mailInNoted < MAIL_IN_EVERY_MS) return;
  mailInNoted = nowMs;
  await noteJob(kv, "mail-in", undefined, new Date(nowMs).toISOString());
}

/** Two sends at the same moment may lose one count; the light needs the proportion, not the last digit. */
export async function notePush(kv: KVNamespace | undefined, sent: number, failed: number, at = new Date().toISOString()): Promise<void> {
  if (!kv || sent + failed === 0) return;
  await quietly("phone notices", async () => {
    const day = (await kv.get<PushDay>(pushKey(at), "json")) ?? { sent: 0, failed: 0 };
    await kv.put(pushKey(at), JSON.stringify({ sent: day.sent + sent, failed: day.failed + failed }), { expirationTtl: DAYS_3 });
  });
}

export async function readPush(kv: KVNamespace, at: string): Promise<PushDay> {
  return (await kv.get<PushDay>(pushKey(at), "json")) ?? { sent: 0, failed: 0 };
}
