# Store-review copy

> **Last verified: 2026-12-27** against `src/api/lib/review-route.ts`, `review-app.ts`, `review-db.ts`, `review-worker/`, `scripts/setup-review-copy.mjs`, on a local Postgres 16. Not yet switched on anywhere.

Apple and Google reviewers sign in on the live address. They get the same app over invented data, and nothing they do touches the business's records.

## How it works

- **Same database server, a second set of tables.** Schema `review`, a structural copy of `public`, filled with invented rows.
- **A login that sees only that.** `hookka_review` has no grant on `public`. The boundary is the database's permissions, not a query filter.
- **A second Worker** (`review-worker/`) runs the same app on that login. It has no public address. A second process, not a second connection, because the app keeps state in module variables which one process would share between both databases.
- **The live Pages Function only forwards** (`src/api/lib/review-route.ts`), and only once `REVIEW_APP` is bound:

| Request | Goes to the copy when |
|---|---|
| Office sign-in, forgot password | the email ends `@store-review.invalid` |
| `/worker` sign-in, PIN reset | the employee number is `REVIEW<digits>` |
| Invite link, password reset | the token starts `rv_` |
| Anything signed in | the session or worker token starts `rv_` |
| No sign-in at all | the cookie set at review sign-in is present, except on `/api/auth/*` and `/api/worker-auth/*` |

A review credential exists only in `review` and a real one only in `public`, so changing the mark gets a 401 either way. If the copy cannot answer, the request is refused (503); the real database is never tried.

## What the reviewer cannot do

- Email, push, Sheets, HR, IT Support, meetings, the company chat, AI and Google sign-in are off: the Worker hands the app no key or binding for them (`reviewEnv`).
- Scheduled jobs, webhooks and connector routes answer 403 (`CLOSED_IN_REVIEW`). The Worker has no cron.
- **A banner** on every screen of the copy reads "Store review copy. Nothing here is real."
- **Storage stops** after 200 MB of changes between rebuilds, files and pictures included; signing in still works and a rebuild resets it.
- **A browser already signed in** to the company system is refused a review sign-in until it signs out.
- **Request account removal** answers as sent and sends nothing: the live one files an IT ticket, which the copy cannot do. The IT Support page says it is not connected.
- **Files go to the copy's own R2 bucket** (`REVIEW_FILES`), never to the business's storage, whose key the copy does not have. Upload types and size limits are the app's own. The bucket stops at 200 MB or 500 files, and step 4 gives it an expiry rule. The clock-in selfie and a reported problem's photo are stored in the database, as on the live side.

## Limits worth knowing

- Both sides share one database server. `hookka_review` is capped at 10 connections, 15 seconds per statement and 3 seconds waiting on a lock. The review Worker proves its login again at most a minute after the last time, and gives that 5 seconds.
- A database login can always read Postgres's own catalogs (names of tables and columns, approximate row counts), never their rows. The app gives the reviewer no way to run a query of their own.
- Anyone on the internet who sends a marked token or cookie reaches the copy. All there is to see is invented.
- Trigram search indexes are not copied.

## Switching it on

Steps marked **owner** need someone with the database, Cloudflare and GitHub accounts.

1. **Owner.** Merge the pull request. Nothing changes: nothing is bound or deployed.
2. **Owner.** Plan, from a clone of `main` after `npm ci`. It reads the catalog only. Write `@ # / ?` in the password as `%40 %23 %2F %3F`:
   `REVIEW_ADMIN_DATABASE_URL=<admin connection, direct or session pooler> node --import tsx/esm scripts/setup-review-copy.mjs`
3. **Owner.** Build, adding `REVIEW_DB_PASSWORD=<new random, 24+ characters>`:
   `... node --import tsx/esm scripts/setup-review-copy.mjs --apply --confirm BUILD-REVIEW-COPY`
   It writes only the role and the schema, in one transaction. Keep the printed invite link and phone digits. The invite lasts 3 days; `--apply ... --reset-reviewer` makes a new one.
4. **Owner.** In Cloudflare, create a Hyperdrive config like the live one but logging in as `hookka_review` (through the Supabase pooler the user is `hookka_review.<project ref>`), **caching off**, origin connection limit 5. Create a new KV namespace, and a new R2 bucket `hookka-review-files` with a lifecycle rule that deletes objects after 14 days. Never reuse a bucket or namespace that holds anything else.
5. Put the two ids in `review-worker/wrangler.toml` (pull request, merge).
6. **Owner.** First check two things. The review Worker is about 3.8 MB compressed, over the 3 MB limit of the Workers Free plan, so the account must be on a paid plan. The token in the `CLOUDFLARE_API_TOKEN` secret must be allowed to edit Workers scripts and to bind KV, R2 and Hyperdrive, not only to deploy Pages. Then set the GitHub repository variable `REVIEW_WORKER_DEPLOY` to `true` and re-run the deploy of `main`. Check the Worker `hookka-erp-review` exists and has no route and no `workers.dev` address.
7. Uncomment `[[services]]` (`REVIEW_APP`) in the root `wrangler.toml` (pull request, merge). This is the switch. It must come after step 6: binding a Worker that does not exist fails the deploy.
8. **Owner.** In a private window open the invite link and set the password. Then `/worker`, `REVIEW01`, the printed four digits, choose a PIN.
9. **Owner.** Check: the office account lists only invented records; a real account still works; signing out and in as yourself shows real data. Then sign out of the worker app as well, so your browser and phone are not left in the copy.
10. **Owner.** Give the store review forms the two sign-ins.

**Switching off:** remove the `[[services]]` block and deploy. Reviewer sign-ins then fail as unknown accounts; nothing else changes. To remove the data: `DROP SCHEMA review CASCADE; DROP ROLE hookka_review;`.

## Keeping it in step

- **Code:** the deploy of `main` publishes the review Worker too (step 6).
- **Tables:** after a migration, run step 3 again (no `REVIEW_DB_PASSWORD` needed). It drops the schema, rebuilds it from the live structure and reseeds; the reviewer's password and PIN are kept, and whatever the reviewer had entered is gone. Do it before each store submission. The reviewer's payslip is dated the month of the build, and My Pay offers Print for the current month only, so rebuild again if a review runs into a new month.
- **Backups:** the nightly dump now includes `review`. Restoring it elsewhere needs the `hookka_review` role to exist first, or `pg_restore --no-owner`.

## Tests

`tests/review-route.test.mjs` (routing, marks, settings, refusals) and `tests/pg/store-review.test.mjs` (the copy built by the setup code, the whole app on it, real grants).
