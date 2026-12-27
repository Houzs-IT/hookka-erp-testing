# Store-review copy

> **Last verified: 2026-12-27** against `src/api/lib/review-route.ts`, `review-app.ts`, `review-db.ts`, `review-worker/`, `scripts/setup-review-copy.mjs`, on a local Postgres 16; the Cloudflare commands of `--prompt` with wrangler 4.172.1 against a stand-in API, not against Cloudflare. Not yet switched on anywhere.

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

Each step says who does it. **Owner** steps need a person with the database, Cloudflare and GitHub accounts; **Claude** does the rest when the owner says so.

1. **Claude**, on the owner's word. Merge the pull request. Nothing changes: nothing is bound or deployed.
2. **Claude.** On the Mac the owner will use, make a clean copy of `main` and run `npm ci` in it (Node 22.12 or newer).
3. **Owner.** In that folder, once: `npx wrangler login`, and sign in with the Cloudflare account that runs erp.hookka.com. Then in Supabase, **Database Settings**, **SSL Configuration**, click to download the certificate, and tell Claude. Nothing else to do with the file.
   **Claude** moves it from Downloads to `~/.hookka-review/database-ca.crt` (the folder is hidden from Finder; make it with mode 700). The certificate is public, not a secret. Without it step 4 is likely to stop at its first question (not run against the live database).
4. **Owner.** In that folder:

       node --import tsx/esm scripts/setup-review-copy.mjs --prompt

   - Paste the database's admin connection string when asked (Supabase, **Connect**, **Session pooler**, with the database password filled in; write `@ # / ?` in it as `%40 %23 %2F %3F`). Nothing shows as you paste. Do not paste it anywhere else.
   - Read the plan, then type `BUILD-REVIEW-COPY`.
   - Type `yes` to make the Cloudflare pieces.

   The script builds the copy (role and schema only, in one transaction), makes the login's password itself without showing it, and through wrangler makes the Hyperdrive config `hookka-erp-review` (logging in as `hookka_review`, **caching off**, connection limit 5), the KV namespace `hookka-review-sessions` and the R2 bucket `hookka-review-files` with a 14-day expiry. It prints two ids. It writes the reviewer's one-time invite link and phone digits to `~/.hookka-review/sign-in.txt`, readable only by your user.

   **If it stops half way**, run the same command again: it keeps what it made. It never reuses or changes a Cloudflare piece it has no record of making; if it names one and this is the first setup, delete that piece in the Cloudflare dashboard and run again. If it says the database's certificate could not be checked, the file of step 3 is missing or wrong: download it again, have **Claude** put it in place, and run again.
5. **Claude.** Put the two printed ids (not secrets) in `review-worker/wrangler.toml` (pull request, merge on the owner's word).
6. **Owner.** Check two things. The review Worker is about 3.8 MB compressed, over the 3 MB limit of the Workers Free plan, so the account must be on a paid plan. The token in the `CLOUDFLARE_API_TOKEN` GitHub secret must be allowed to edit Workers scripts and to bind KV, R2 and Hyperdrive, not only to deploy Pages.
7. **Claude**, on the owner's word. Set the GitHub repository variable `REVIEW_WORKER_DEPLOY` to `true` and re-run the deploy of `main`. Check the Worker `hookka-erp-review` exists and has no route and no `workers.dev` address.
8. **Claude**, on the owner's word. Uncomment `[[services]]` (`REVIEW_APP`) in the root `wrangler.toml` (pull request, merge). This is the switch. It must come after step 7: binding a Worker that does not exist fails the deploy.
9. **Owner.** Open `~/.hookka-review/sign-in.txt`. In a private window open the invite link and choose the password. Then `/worker`, `REVIEW01`, the four digits, choose a PIN. The link lasts 3 days; if it has expired, run step 4 again.
10. **Owner.** Check: the office account lists only invented records; a real account still works; signing out and in as yourself shows real data. Then sign out of the worker app as well, so your browser and phone are not left in the copy.
11. **Owner.** Give the store review forms the two sign-ins, then delete `sign-in.txt`.

**Switching off:** **Claude** removes the `[[services]]` block and deploys. Reviewer sign-ins then fail as unknown accounts; nothing else changes. To remove the data the **owner** runs `DROP SCHEMA review CASCADE; DROP ROLE hookka_review;` and deletes the Hyperdrive config (it holds that login's password; setting up again needs it gone).

## Keeping it in step

- **Code:** the deploy of `main` publishes the review Worker too (step 7).
- **Tables:** after a migration the **owner** runs the command of step 4 again, on the same Mac, from an up-to-date `main`. It drops the schema, rebuilds it from the live structure and reseeds; the login's password, the Cloudflare pieces, the reviewer's password and PIN are kept, and whatever the reviewer had entered is gone. `--reset-reviewer` also drops the reviewer's password and PIN and writes a new sign-in file. Do it before each store submission. The reviewer's payslip is dated the month of the build, and My Pay offers Print for the current month only, so rebuild again if a review runs into a new month.
- **Backups:** the nightly dump now includes `review`. Restoring it elsewhere needs the `hookka_review` role to exist first, or `pg_restore --no-owner`.

Without `--prompt` the script reads `REVIEW_ADMIN_DATABASE_URL` and `REVIEW_DB_PASSWORD` from the environment and only plans unless given `--apply --confirm BUILD-REVIEW-COPY`; it prints the invite link and makes nothing in Cloudflare. Setting `REVIEW_DB_PASSWORD` there, once the Hyperdrive config exists, cuts the copy off until the config is given the same password.

## Tests

`tests/review-route.test.mjs` (routing, marks, settings, refusals) and `tests/pg/store-review.test.mjs` (the copy built by the setup code, the whole app on it, real grants, and `--prompt` run as a process with a stand-in wrangler, `tests/pg/_fake-wrangler.cjs`).
