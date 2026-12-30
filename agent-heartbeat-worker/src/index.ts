// ---------------------------------------------------------------------------
// hookka-agent-heartbeat — standalone Cloudflare Cron Worker
// ---------------------------------------------------------------------------
// Self-contained. NOT part of the hookka-erp-testing Pages app.
//
// WHY THIS EXISTS
//   The ERP's agent system (production scheduler, delivery agent, employee /
//   service digests, backlog drain, the punctual 07:00 report + 07:30 delivery
//   crons' fallback) is driven by a single dumb beat: POST
//   /api/internal/agents/heartbeat. The endpoint carries NO cadence knowledge —
//   each beat it asks the scheduler which agents are due and self-throttles
//   (min 1h gap between real agent runs, max 6/day, per-agent once-a-day
//   digests, owner Pause / kill switch). So calling it too often is HARMLESS:
//   every extra beat just self-skips work that already ran.
//
//   The beat used to be driven ONLY by GitHub Actions cron
//   (.github/workflows/agent-heartbeat.yml). GitHub does NOT honour a schedule:
//   measured 2026-07-16, a nominally-hourly beat actually fired every 1–3.5
//   HOURS (a 23:58 → 03:27 gap), starving every agent and delaying the morning
//   brief. Cloudflare's own Cron Triggers fire on time, so this worker is the
//   RELIABLE driver; the GitHub workflow stays as a belt-and-suspenders
//   fallback (the endpoint dedups/self-throttles, so double-firing is a no-op).
//
//   Pages Functions cannot host a Cron Trigger (Workers-only) — see the root
//   wrangler.toml "Cron Trigger" note. Hence this sibling Worker, mirroring the
//   hookka-mail-inbound pattern.
//
// WHAT IT DOES
//   On each scheduled() tick: POST HEARTBEAT_URL with the x-cron-secret header
//   (constant-time-compared server-side against the ERP's CRON_SECRET), warm the
//   lists, and on the 5-minute tick start the timed jobs that are due
//   (jobs.ts). All the intelligence lives in the endpoints. A non-200 is logged
//   and rethrown so the failure shows in `wrangler tail` / the CF dashboard.
// ---------------------------------------------------------------------------

import { jobsDueAt, type Job } from "./jobs";

// The quality checks can take minutes; a scheduled run may last 15.
const JOB_TIMEOUT_MS = 10 * 60_000;

interface Env {
  // Shared secret presented to the ERP as `x-cron-secret`. MUST equal the ERP's
  // CRON_SECRET (>= 16 chars). Secret — set via `wrangler secret put CRON_SECRET`,
  // never in wrangler.toml.
  CRON_SECRET: string;
  // Sent as `x-push-secret` for the clock reminder. MUST equal the ERP's
  // PUSH_CRON_SECRET. Without it the reminder is skipped.
  PUSH_CRON_SECRET?: string;
  // Where the timed jobs go (default https://erp.hookka.com).
  ERP_URL?: string;
  // The ERP heartbeat endpoint. Plain var (not a secret) so it travels with the
  // deploy: https://erp.hookka.com/api/internal/agents/heartbeat
  HEARTBEAT_URL: string;
  // The ERP list-warming endpoint. Same CRON_SECRET. Plain var so it travels
  // with the deploy: https://erp.hookka.com/api/internal/warm-lists
  WARM_LISTS_URL: string;
}

// Minimal local shapes so this type-checks without @cloudflare/workers-types.
interface ScheduledController {
  readonly scheduledTime: number;
  readonly cron: string;
}
interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

async function beat(env: Env): Promise<void> {
  if (!env.CRON_SECRET || env.CRON_SECRET.length < 16) {
    // Fail loud rather than silently POSTing an empty secret (which the ERP
    // rejects 401). Surfaces in the deploy/tail logs so the missing
    // `wrangler secret put CRON_SECRET` step is obvious.
    throw new Error(
      "[hookka-agent-heartbeat] CRON_SECRET unset or too short — run `wrangler secret put CRON_SECRET`",
    );
  }
  const url = env.HEARTBEAT_URL || "https://erp.hookka.com/api/internal/agents/heartbeat";
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cron-secret": env.CRON_SECRET },
    body: "{}",
  });
  const body = await res.text().catch(() => "");
  if (!res.ok) {
    // Throw so the tick is marked failed in the CF dashboard / `wrangler tail`.
    // The next tick (30 min later) retries — the endpoint is idempotent.
    throw new Error(`heartbeat POST failed: ${res.status} ${res.statusText} ${body}`.trim());
  }
  console.log(`[hookka-agent-heartbeat] ${res.status} ${body}`.trim());
}

// ---------------------------------------------------------------------------
// List warming — the second thing GitHub cron was failing to drive.
//
// .github/workflows/warm-lists.yml asks for `*/5 * * * *`. What GitHub actually
// delivered, measured 2026-08-02: roughly ONE run per hour, with 2h+ gaps
// (06:17 → 08:36, 12:39 → 14:13) and a 2-hour hole at the time of measurement.
// 288 scheduled ticks a day, ~20 real ones. Every production snapshot row was
// over eight hours old and not one was under ten minutes.
//
// That is the same disease this worker already exists to cure for the agent
// heartbeat (see the header: GitHub drifted 1–3.5h there). Cloudflare Cron
// Triggers fire on time, so the warm tick moves here too. The GitHub workflow
// stays as a fallback — the endpoint is idempotent, so double-firing is a no-op.
// ---------------------------------------------------------------------------
async function warmLists(env: Env): Promise<void> {
  if (!env.CRON_SECRET || env.CRON_SECRET.length < 16) {
    throw new Error(
      "[hookka-agent-heartbeat] CRON_SECRET unset or too short — run `wrangler secret put CRON_SECRET`",
    );
  }
  const url = env.WARM_LISTS_URL || "https://erp.hookka.com/api/internal/warm-lists";
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cron-secret": env.CRON_SECRET },
    body: "{}",
  });
  const body = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(`warm-lists POST failed: ${res.status} ${res.statusText} ${body}`.trim());
  }
  // Logged in full: the per-warmer ok/failed map in this body is how the
  // overdue-counts warmer was caught returning 500 on all ten variants.
  console.log(`[hookka-agent-heartbeat] warm-lists ${res.status} ${body}`.trim());
}

// ---------------------------------------------------------------------------
// Timed jobs (jobs.ts). GitHub's schedules start them hours late; its workflows
// stay as a fallback, except the clock reminder, which only runs from here.
// ---------------------------------------------------------------------------
async function runJob(env: Env, job: Job): Promise<void> {
  const secret = job.secret === "push" ? env.PUSH_CRON_SECRET : env.CRON_SECRET;
  if (!secret || secret.length < 16) {
    if (job.secret === "push") {
      console.warn(`[hookka-agent-heartbeat] ${job.name} skipped: PUSH_CRON_SECRET is not set on this worker`);
      return;
    }
    throw new Error(`${job.name}: CRON_SECRET unset or too short`);
  }
  const base = (env.ERP_URL || "https://erp.hookka.com").replace(/\/+$/, "");
  const res = await fetch(base + job.path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [job.secret === "push" ? "x-push-secret" : "x-cron-secret"]: secret,
    },
    body: job.body,
    signal: AbortSignal.timeout(JOB_TIMEOUT_MS),
  });
  await res.text().catch(() => "");
  if (!res.ok) throw new Error(`${job.name}: ${res.status} ${res.statusText}`.trim());
  console.log(`[hookka-agent-heartbeat] ${job.name} ${res.status}`);
}

// All jobs are started; one failing does not stop the others. Rejects when any
// failed, so the tick shows as failed.
async function runJobs(env: Env, due: Job[]): Promise<void> {
  const results = await Promise.allSettled(due.map((job) => runJob(env, job)));
  const failed: string[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") return;
    const reason = r.reason instanceof Error ? r.reason.message : String(r.reason);
    // fetch's own errors (time limit, network) do not name the job.
    const line = reason.startsWith(due[i].name) ? reason : `${due[i].name}: ${reason}`;
    console.error(`[hookka-agent-heartbeat] failed: ${line}`);
    failed.push(line);
  });
  if (failed.length) throw new Error(`timed jobs failed: ${failed.join("; ")}`);
}

// Constant-time string compare over SHA-256 digests.
async function secretMatches(given: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export default {
  // Cloudflare invokes this on every cron tick declared in wrangler.toml.
  // Two schedules are declared; `controller.cron` says which one fired.
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Warming runs on the 5-minute tick. The heartbeat keeps its own 30-minute
    // cadence — it self-throttles anyway, but there is no reason to beat it 6×
    // more often just because warming needs to be frequent.
    ctx.waitUntil(warmLists(env));
    if (controller.cron !== "*/5 * * * *") ctx.waitUntil(beat(env));
    // Only the 5-minute cron runs the table: both crons fire at :00 and :30.
    // The time is the slot's, not the clock's, so a late start loses nothing.
    else ctx.waitUntil(runJobs(env, jobsDueAt(new Date(controller.scheduledTime))));
  },

  // Manual trigger. It needs the worker's own CRON_SECRET in
  // `x-cron-secret` (constant-time compare) and answers only "beat ok" /
  // "beat failed", never the ERP body or error text. Anything else gets 404.
  async fetch(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const given = req.headers.get("x-cron-secret") ?? "";
    if (!env.CRON_SECRET || env.CRON_SECRET.length < 16 || !(await secretMatches(given, env.CRON_SECRET))) {
      return new Response("not found\n", { status: 404 });
    }
    try {
      await beat(env);
      return new Response("beat ok\n", { status: 200 });
    } catch (err) {
      console.error("[hookka-agent-heartbeat] manual beat failed:", err instanceof Error ? err.message : String(err));
      return new Response("beat failed\n", { status: 500 });
    }
  },
};
