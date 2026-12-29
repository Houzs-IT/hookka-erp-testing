# Store-review copy

> **Last verified: 2026-12-30** (shared sign-ins, seeded screens, letterhead and outside pages: on a local copy driven in a headless browser at phone size, and by the tests; the Privacy policy page itself was not loaded). The rest was verified 2026-12-29 against `src/api/lib/review-route.ts`, `review-app.ts`, `review-stand-ins.ts`, `review-db.ts`, `review-worker/`, `scripts/setup-review-copy.mjs`, `.github/workflows/review-copy.yml`, on a local Postgres 16 with a stand-in wrangler and Cloudflare API. Connected on main since #2137 (the `REVIEW_APP` binding is set). The local checks named here do not say what the live address answers. The section "What the office reviewer sees" was checked 2026-12-30 on a local copy driven in a headless browser. The section "What the Worker reviewer sees" was checked 2026-12-29 against `scripts/lib/review-copy-seed.mjs` and `tests/pg/store-review.test.mjs` on a local Postgres 16.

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

- **Change, lock or remove a shared sign-in.** Both stores' reviewers use the same office and worker sign-ins, so the review Worker (`src/api/lib/review-sign-ins.ts`) answers 409 with "This sign-in is shared by the app reviewers, so it cannot be changed here. Everything else works as usual." to: changing or resetting a password, setting up or switching off two-step sign-in, signing out other devices, a PIN reset or bulk PIN generation, switching company and the inter-company settings, and any edit, removal, password reset or PIN change of the reviewer's own user or employee record (or giving another employee the reviewer's number). Other invented people can be edited, and so can the invented company's name and address, until the next rebuild.
- **Lock out the other reviewer with wrong tries.** The app counts wrong passwords and PINs per account as well as per address. For these two sign-ins the review Worker drops the account-wide count, so tries from elsewhere never lock them. Ten wrong tries from one address still lock that address for 15 minutes. One count is left as it is: ten wrong PINs on the worker's change-phone-number form pause that form for both reviewers for 15 minutes, or until the next correct sign-in.
- Email, push, Sheets, HR, the IT Hub, the meeting service, the company chat, AI and Google sign-in are not connected: the Worker hands the app no key or binding for them (`reviewEnv`). Some of their screens are answered inside the copy (next section).
- Scheduled jobs, webhooks and connector routes answer 403 (`CLOSED_IN_REVIEW`). The Worker has no cron.
- **A banner** on every screen of the copy reads "Store review copy. Nothing here is real."
- **Storage stops** after 200 MB of changes between rebuilds, files and pictures included; signing in still works and a rebuild resets it.
- **A browser already signed in** to the company system is refused a review sign-in until it signs out.
- **Request account removal** answers as sent and sends nothing: the live one files an IT ticket, which the copy cannot do.
- **Files go to the copy's own R2 bucket** (`REVIEW_FILES`), never to the business's storage, whose key the copy does not have. Upload types and size limits are the app's own. The bucket stops at 200 MB or 500 files, and step 4 gives it an expiry rule. The clock-in selfie and a reported problem's photo are stored in the database, as on the live side.

## Screens answered by stand-ins

`src/api/lib/review-stand-ins.ts` answers these in the review Worker. It calls nothing outside, answers only a signed-in user of the copy (a change also needs the CSRF pair), asks for the same permission as the real route, and keeps what it keeps in the review schema, so a rebuild resets it. The live Worker never imports it.

| Screen | What the reviewer gets |
|---|---|
| Meetings | Invented rooms, people and meetings. Booking, changing, starting, ending, cancelling, rooms and guest links are kept in the copy. A repeating booking makes one meeting, no clash is checked, nobody is invited, and a guest link opens no page. |
| IT Support | Invented tickets. New tickets and replies are kept in the copy and reach no IT desk. |
| Mail Center | Invented mail in the reviewer's own mailbox. A send or reply is recorded as sent in the copy, with its Bcc and the names of its attachments, and goes nowhere. |
| System Health | Invented or empty figures, with the page's "No live data" banner. Super Admin only. `/api/admin/health` itself stays closed. |
| Document scanning | The file is not read. Every scan gives the same invented order, supplier invoice, bill or petty cash row, labelled "Demo answer". |
| Assistant | One fixed reply that starts "Demo answer:". |
| AI approvals | Two invented requests. Approving or rejecting records the choice and changes nothing. |
| AI Connector | One invented connection that can be disconnected. No AI app can connect (`/api/mcp` stays closed). |
| Announcements | Translations are fixed text labelled "(Demo ... translation)". |

An attachment sent to a stand-in keeps its name only and cannot be opened in Mail Center. The Agent Console's runs are the app's own, on the copy's data. Still off: push, Google sign-in, the company chat link, the public guest booking page, and reading a filled R&D form on the product costing page.

## What the Worker reviewer sees

`scripts/lib/review-copy-seed.mjs` makes these, all invented. The window is 21 days starting on the day of the build, so that nothing on the office screens is dated months ahead.

- `REVIEW01` is an **Operator Leader** of Upholstery with four other invented people in it, so the **Team** tab has figures. The four have hours and finished job cards from 31 days before the build to the end of the window (Sundays off, except the 1st of a month). `REVIEW01`'s own stop the day before the build, so no day counts for the reviewer before it has happened.
- **Jobs to scan:** 20 open Upholstery jobs with no outsource paper, `SO-DEMO-J01-01` to `SO-DEMO-J20-01`. Type the number on the Scan screen, pick the Upholstery line and complete it. A finished one stays finished until a rebuild.
- **Quality check:** three pending checks dated each day of the window. Apple and Google share `REVIEW01`, and a submitted check is gone for both, so a day covers three submissions.
- **Outsource papers:** `REVIEW01` is marked outsourced, which is what the Home tile and `/worker/tasks` need. Two papers are still to do (`SO-DEMO-P1-01`, `SO-DEMO-P2-01`); one finished paper shows for the app's usual recent period after the build. Scanning a job with a paper does not complete it: it is sent to the office for approval, and nobody approves it on the copy unless someone signs in to the office side and does.
- **Standard Times** on the Me tab comes from four invented bills of materials.
- **Clock In** is left for the reviewer: no punch is seeded on the day of the build or after it.
- **History** and the live pay figure for `REVIEW01` show the days before the build, plus what the reviewer does. In a month after the build month they start empty, so rebuild just before submitting. The other four people's days run ahead of today, and the office screens of the copy show them.
- My Pay has a payslip for the month of the build and the month before, so a rebuild just after a new month still shows one. Print is offered for the current month only.

## What the office reviewer sees

The same seed, with `scripts/lib/review-copy-seed-lists.mjs`, puts invented rows behind the office lists and the accounting reports: a few records of each kind, suppliers' prices, a balanced ledger for this month and the three before, stock accounts with stock values for last month (posted) and this month (draft), stock on two racks, one service order and one legacy repair order, production jobs not yet started in the departments, materials on the bills of materials (so material planning shows a shortage), and one demo mailbox that goes to whoever first opens Mail Center. The delivered order is left unbilled, so New Invoice has something to bill.

The phone tells records apart by how an id starts (`inv-`, `po-`, `grn-`, `pi-`), so seeded ids of those kinds keep the prefix.

## What a reviewer sees that is not invented

- **The company's own letterhead** on printed and PDF papers (orders, delivery orders, invoices, purchase orders, payslips): the company name and its public registration details, as built into the app. The records on the paper are invented; no customer or staff record of the business appears.
- **Outside pages the app loads or links to**, the same as on the live side: fonts from Google Fonts, and **Privacy policy**, which opens a page on `houzs-it.github.io` (one for the office app, one for the worker app).

## Limits worth knowing

- Both sides share one database server. `hookka_review` is capped at 10 connections, 15 seconds per statement and 3 seconds waiting on a lock. The review Worker proves its login again at most a minute after the last time, and gives that 5 seconds.
- A database login can always read Postgres's own catalogs (names of tables and columns, approximate row counts), never their rows. The app gives the reviewer no way to run a query of their own.
- Anyone on the internet who sends a marked token or cookie reaches the copy. Every record there is to see is invented.
- Trigram search indexes are not copied.

## Switching it on

The normal way is the GitHub workflow **Store review copy** (`.github/workflows/review-copy.yml`). It uses the database connection and Cloudflare token already stored as repository secrets, so nobody pastes a connection string.

1. **Claude**, on the owner's word. Merge the pull request. Nothing changes: nothing runs on its own.
2. **Claude**, on the owner's word, once, from the Mac: `node --import tsx/esm scripts/review-signin-secrets.mjs --apply`. It chooses the reviewer's office password and worker PIN, stores them as the secrets `REVIEW_OFFICE_PASSWORD` and `REVIEW_WORKER_PIN`, and writes them to `~/.hookka-review/store-sign-in.txt`, readable only by that user. Nothing is printed. (Or the owner types the two secrets on GitHub, **Settings**, **Secrets and variables**, **Actions**: the password needs 12+ characters with a capital, a small letter, a number and a symbol and not the word "reviewer"; the PIN is 6 digits.)
3. **Claude.** Run the workflow in **plan** mode: `gh workflow run review-copy.yml`. It changes nothing. It checks the database certificate, says what it would build, and says what the Cloudflare token may do (Hyperdrive, KV, R2), found out without creating anything (an empty create request that Cloudflare must refuse either way).
4. **If the token lacks a right** the plan says which and the run stops before writing anything.
   - **KV or R2:** **Claude** makes them from the Mac, where wrangler is signed in (`npx wrangler kv namespace create hookka-review-sessions`; `npx wrangler r2 bucket create hookka-review-files` and `npx wrangler r2 bucket lifecycle add hookka-review-files expire-14-days --expire-days 14`), then passes `-f kv_id=<id>` and `-f bucket_made=true` on the run.
   - **Hyperdrive:** it holds the login's password. **Claude** makes it from the Mac's wrangler sign-in, no token change: `node --import tsx/esm scripts/review-hyperdrive-from-mac.mjs --password` (chooses the password, stores it as the secret `REVIEW_DB_PASSWORD`), then step 5, then the same script with `--create` (prints the id), then step 5 again with `-f hyperdrive_id=<id>` (records it), then the script with `--done` (deletes the secret). Or the **owner** adds **Hyperdrive: Edit** to the token in the Cloudflare dashboard.
5. **Claude**, on the owner's word: `gh workflow run review-copy.yml -f mode=apply -f confirm=BUILD-REVIEW-COPY`. In one transaction it builds the schema and the login and sets the two reviewer sign-ins; then it makes the Hyperdrive config `hookka-erp-review` (logging in as `hookka_review`, **caching off**, connection limit 5), the KV namespace `hookka-review-sessions` and the R2 bucket `hookka-review-files` with a 14-day expiry, and reads everything back on a new connection. The log prints the two ids.
6. **Claude.** Put the two printed ids (not secrets) in `review-worker/wrangler.toml` (pull request, merge on the owner's word).
7. **Claude**, checking with the owner. The review Worker is about 3.8 MB compressed; the account accepted it on 29 Dec 2026, published from the Mac (`npx wrangler deploy --config review-worker/wrangler.toml`). The `CLOUDFLARE_API_TOKEN` secret must also be allowed to edit Workers scripts and to bind KV, R2 and Hyperdrive, not only to deploy Pages. A right it lacks only the **owner** can add.
8. **Claude**, on the owner's word. Set the GitHub repository variable `REVIEW_WORKER_DEPLOY` to `true` and re-run the deploy of `main`. Check the Worker `hookka-erp-review` exists and has no route and no `workers.dev` address.
9. **Claude**, on the owner's word. Uncomment `[[services]]` (`REVIEW_APP`) in the root `wrangler.toml` (pull request, merge). This is the switch. It must come after step 8: binding a Worker that does not exist fails the deploy.
10. **Owner.** Open `~/.hookka-review/store-sign-in.txt`. In a private window sign in at erp.hookka.com with the office sign-in, then on `/worker` with `REVIEW01` and the PIN. Check the office account lists only invented records and a real account still works; sign out of both.
11. **Owner.** Give the store review forms the two sign-ins from that file. Keep it for the next submission.

**What the log shows.** The repository is public. The script prints no address, host, project reference, password, PIN or link, masks them for GitHub, and keeps no artifact. The record of the Cloudflare pieces it made (ids only) is the comment on the login `hookka_review`, since a runner keeps no files.

**The certificate.** The workflow fetches Supabase's public root certificate over HTTPS and the connection is checked against it, including the host name. If the stored connection string is the transaction pooler (port 6543) the run uses the same pooler's session port 5432.

### Without GitHub: from one computer

`node --import tsx/esm scripts/setup-review-copy.mjs --prompt` still works: it asks for the database's admin connection string (Supabase, **Connect**, **Session pooler**; write `@ # / ?` in the password as `%40 %23 %2F %3F`), needs `npx wrangler login` with the account that runs erp.hookka.com and the certificate from Supabase's **SSL Configuration** saved as `~/.hookka-review/database-ca.crt`, keeps its record in `~/.hookka-review`, and writes an invite link and phone digits to `sign-in.txt` there instead of using the two secrets.

**Switching off:** **Claude** removes the `[[services]]` block and deploys. Reviewer sign-ins then fail as unknown accounts; nothing else changes. To remove the data someone with database access runs `DROP SCHEMA review CASCADE; DROP ROLE hookka_review;` and deletes the Hyperdrive config (it holds that login's password; setting up again needs it gone).

## Keeping it in step

- **Code:** the deploy of `main` publishes the review Worker too (step 7).
- **Tables:** after a migration, and before each store submission, **Claude** runs step 5 again (`main`, nothing needed from the owner). It drops the schema, rebuilds it from the live structure and reseeds; the login's password, the Cloudflare pieces and the two sign-ins are kept, and whatever the reviewer had entered is gone. To change the sign-ins run step 2 with `--new`, then step 5. The reviewer's payslips are for the month of the build and the month before, and My Pay offers Print for the current month only, so rebuild again if a review runs into a new month.
- **Backups:** the nightly dump now includes `review`. Restoring it elsewhere needs the `hookka_review` role to exist first, or `pg_restore --no-owner`.

Without `--prompt` or `--ci` the script reads `REVIEW_ADMIN_DATABASE_URL` and `REVIEW_DB_PASSWORD` from the environment and only plans unless given `--apply --confirm BUILD-REVIEW-COPY`; it prints the invite link and makes nothing in Cloudflare. Setting `REVIEW_DB_PASSWORD` there, once the Hyperdrive config exists, cuts the copy off until the config is given the same password.

## Tests

`tests/review-route.test.mjs` (routing, marks, settings, refusals), `tests/review-stand-ins.test.mjs` (the stand-ins call nothing outside and the live site cannot reach them) and `tests/pg/store-review.test.mjs` (the copy built by the setup code, the whole app on it, real grants, and `--prompt` and `--ci` run as processes with a stand-in wrangler, `tests/pg/_fake-wrangler.cjs`); `tests/review-copy-workflow.test.mjs` (the workflow's shape).
