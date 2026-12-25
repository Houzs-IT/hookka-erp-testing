# Going back to the previous version

> **Last verified: 2026-12-25** against `.github/workflows/deploy.yml`, `deploy-cron-worker.yml`,
> `wrangler.toml` and `GET /api/health` in `src/api/worker.ts`. **Not tried:** neither way has been
> rehearsed, and the Cloudflare and GitHub screens were not opened.

For the day a release breaks something.

**Going back does not undo a database change.** A migration that was applied stays applied, a
column the new code added on first use stays, and the older code then runs against the newer
database. Look first at what the bad change added under `migrations-postgres/` and what it writes.
If the older code cannot work with that, do not go back: fix forward with a new change.

## Which version is live

Open `https://erp.hookka.com/api/health`. The field `commit` is the commit that is running. Note it
down before you change anything. On GitHub, `main`'s history shows which pull request it came from.

## Way 1: put the previous version back (fastest)

Needs access to the Cloudflare account the releases go to.

1. In Cloudflare, open **Workers & Pages**, then the Pages project `hookka-erp-testing` (it is the
   live system despite its name).
2. Under **Deployments**, find the last Production deployment from before the bad change.
3. Open its `...` menu and choose **Rollback to this deployment**.

This changes only what is served. The bad change is still on `main`, and the next release publishes
it again, so do way 2 as well.

## Way 2: take the change out of `main`

Needs permission to merge on GitHub.

1. Open the bad pull request and press **Revert**.
2. If it added a file under `migrations-postgres/` that was already applied, put that file back in
   the revert. An applied file is never removed or edited.
3. Merge the new pull request. The release runs the tests and type check first, so allow several
   minutes. If the database check stops it, use way 1 and read what the check names.

## What neither way undoes

- A database change, and records the bad version wrote or deleted. For lost records see
  [`docs/DR-RUNBOOK.md`](../DR-RUNBOOK.md).
- Anything already sent: emails, phone notifications, messages to other systems.
- The timer worker (`agent-heartbeat-worker/`). It is published on its own: to go back, revert
  its change on `main`, then on GitHub run **Actions > Deploy cron worker**.
- Settings and secrets changed by hand in Cloudflare or GitHub.

## Check afterwards

1. `https://erp.hookka.com/api/health` shows the commit you expected (after way 2, the revert's).
2. `https://erp.hookka.com/api/pg-ping` answers without an error.
3. Sign in, reload, and do the thing that was broken. Ask people who have the page open to reload.

## Undoing a database change

Nothing does this for you. Some migration files say how in their first lines (`Down:`). Put that
step in a **new** migration, try it on staging, then apply it the normal way
(`migrations-postgres/README.md`).
