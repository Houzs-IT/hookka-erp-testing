# hookka-agent-heartbeat

A tiny standalone Cloudflare **Cron Worker** that drives the ERP agent heartbeat,
list warming and the ERP's other timed jobs on time.

## What it starts

| Tick | What |
|------|------|
| `*/30` | agent heartbeat |
| `*/5` | list warming, and the jobs in `src/jobs.ts` that are due |

Timed jobs (`src/jobs.ts`, times in UTC; all are `POST` with body `{}` unless shown):

| Job | When | Path |
|-----|------|------|
| waiting mails | every 5 min | `/api/internal/process-email-outbox` |
| health report to the IT Hub | every 5 min | `/api/internal/health-hub-report` |
| scan queue | every 15 min | `/api/internal/scan-queue-sweep` |
| audit replay | every 30 min | `/api/internal/replay-audit-dlq` |
| daily reports | every 15 min | `/api/internal/reports/due-trigger` |
| automatic clock-out | 16:30, 18:00 | `/api/internal/auto-clockout` |
| floor history | 18:15 | `/api/internal/floor-live-snapshot` |
| payroll drafts, last month | 19:00, 21:00 | `/api/internal/payroll-draft-refresh` body `{"which":"previous"}` |
| payroll drafts, this month | 19:05, 21:05 | `/api/internal/payroll-draft-refresh` body `{"which":"current"}` |
| quality checks | 04:00, 08:00 | `/api/qc-pending/trigger` |
| clock reminder | 00:00 `IN`, 10:00 `OUT` | `/api/push/clock-reminder` |

GitHub's workflows for these keep their schedules as a fallback (GitHub starts
them hours late), except `push-clock-reminder.yml`, which is manual only. The health report has no
GitHub fallback: the hub warns after 15 minutes without one. A job
that fails is logged with its name and status and marks the tick as failed; the
others still run.

## Why

The ERP's whole agent system (production scheduler, delivery agent, employee /
service daily digests, the proposals-backlog drain, and the fallback for the
punctual 07:00 report + 07:30 delivery crons) runs off one dumb beat:

```
POST https://erp.hookka.com/api/internal/agents/heartbeat   (x-cron-secret gated)
```

The endpoint carries no cadence — each beat it asks the scheduler what's due and
**self-throttles** (min 1h between real agent runs, max 6/day, once-a-day
digests, owner Pause / kill switch). So calling it too often is harmless.

It used to be driven **only** by GitHub Actions cron. GitHub does not honour a
schedule: measured 2026-07-16, a nominally-hourly beat fired every **1–3.5
hours** (a 23:58 → 03:27 gap), starving every agent and delaying the morning
brief. Cloudflare's own Cron Triggers fire on time — so this worker is the
reliable driver. The GitHub workflow stays as a belt-and-suspenders fallback
(the endpoint dedups, so double-firing is a no-op).

Pages Functions can't host a Cron Trigger (Workers-only), so this lives as a
sibling Worker — same pattern as `../mail-inbound-worker`.

## Deploy (one-time)

From this directory:

```bash
# 1. Deploy the worker + its cron trigger (uses the Hookka CF account already
#    pinned in wrangler.toml; `wrangler whoami` should show account
#    816e457307d7fa0491c2a08a72ad5dcd).
npx wrangler deploy

# 2. Set the shared secret — MUST be the SAME value as the ERP's CRON_SECRET
#    (the one agent-heartbeat.yml uses). Paste it when prompted; it is never
#    stored in the repo.
npx wrangler secret put CRON_SECRET
```

The clock reminder also needs `npx wrangler secret put PUSH_CRON_SECRET` (the
ERP's `PUSH_CRON_SECRET`); without it the worker skips that job and says so in
the log. `.github/workflows/deploy-cron-worker.yml` does the deploy and both
secrets from the repo secrets.

That's it. The crons start firing on the next tick.

## Verify

```bash
# Fire one beat by hand (no need to wait for the cron) and watch the response:
curl -i https://hookka-agent-heartbeat.<your-workers-subdomain>.workers.dev/
#   200 "beat ok" + the endpoint's JSON  → secret is right, wired up
#   500 "beat failed: 401 …"             → CRON_SECRET doesn't match the ERP's

# Live logs:
npx wrangler tail
```

Or confirm from the ERP side: the **Agent Console** should start showing beats
every 30 min, and `agent_runs` rows should stop having multi-hour gaps.

## Config

| What | Where | Notes |
|------|-------|-------|
| Cadence | `wrangler.toml` `[triggers] crons` | `*/30 * * * *` — tighter than hourly on purpose (prompt fallback + faster backlog drain); endpoint self-throttles real runs to 1h. |
| Endpoint | `wrangler.toml` `[vars] HEARTBEAT_URL` | plain var, travels with the deploy |
| Timed jobs | `src/jobs.ts`; `[vars] ERP_URL` | a test copy changes `ERP_URL`, `HEARTBEAT_URL` and `WARM_LISTS_URL` |
| Secret | `wrangler secret put CRON_SECRET` | must equal the ERP's `CRON_SECRET`; never in the repo |
| Secret | `wrangler secret put PUSH_CRON_SECRET` | clock reminder only |

## Rollback

```bash
npx wrangler delete            # removes the worker + its cron entirely
```

The GitHub Actions schedules keep running, so deleting this returns those jobs to
GitHub's late starts. The clock reminder then stops: it has no GitHub schedule.
