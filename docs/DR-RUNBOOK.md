# Disaster Recovery Runbook

> **Last verified: 2027-01-01** against `.github/workflows/backup.yml` (the dump step and the two off-site steps), `.github/workflows/restore-drill.yml`, `scripts/backup-offsite.sh` and `scripts/restore-drill.sh`: only the sections "Off-site copy" and "Monthly restore drill", the 2027-01-01 notes, and items 1, 4 and 6 of "What MUST happen". Nothing else re-checked. **Prod state UNMEASURED:** no off-site copy has been stored and no drill has run yet; both wait for the secrets listed there.
> **Last verified: 2026-12-25** against `scripts/check-schema-applied.mjs`: only restore step 4. Nothing else re-checked.
> **Last verified: 2026-10-16** (branch `fix/po-list-cache-main`, to `main`): only the `src/api/worker.ts` / `production-orders.ts` line refs, shifted by the list ETag change and re-read at their new lines. Nothing else re-checked.
> **Last verified: 2026-08-14** (branch `docs/docs-vs-code-audit`) — corrected against the
> source by the prose audit; the row(s) touched here are itemised in
> [`docs/DOCS-VS-CODE-AUDIT.md`](DOCS-VS-CODE-AUDIT.md). Only the claims listed there were
> re-verified; the rest of this file still carries its earlier stamp.

> **Last verified: 2026-08-13** against `.github/workflows/backup.yml` (every step), `src/api/cron/daily-backup.ts:53-151`, `src/api/worker.ts:823` (`POST /api/internal/backup-prune`), `wrangler.toml` (`[triggers]` still commented out), and `ls scripts/`.
> Corrected 2026-08-13: three load-bearing claims were false. (1) **There is no GitHub Actions artifact.** `backup.yml` contains zero `upload-artifact` steps, so the "off-vendor floor, 90-day artifact" this runbook leans on in three places does not exist. (2) Retention is no longer pruned by the Workers cron — that cron was never provisioned and never ran; `backup.yml` now calls `POST /api/internal/backup-prune` after each upload. (3) `scripts/verify-journal-hash-chain.mjs` does not exist, so drill step 6 cannot be run as written.

> **Added 2026-08-19 — why the missing off-vendor copy has not simply been added.**
> The gap is real: `backup.yml` dumps *from* Supabase and stores *in* Supabase, so a
> lost or compromised Supabase account takes the database and every backup with it.
> The obvious fix — an `upload-artifact` step — is **the dangerous one**: this
> repository is **PUBLIC** (verified 2026-08-19), and workflow artifacts on a public
> repo are downloadable by anyone, so it would publish the entire production database.
> A real off-vendor copy needs a destination outside this repo (a second cloud
> account), or the repo made private first — owner decisions A1/A2 in
> [`OWNER-DECISIONS.md`](OWNER-DECISIONS.md). **Until one of those happens, the
> absence is the safe state, not an oversight to close.** Recorded here because it
> was written down nowhere: it looked exactly like a missed step, which is how a
> deliberate constraint gets "fixed" by the next reader.

> **Added 2027-01-01 — the off-vendor copy now has a safe destination.** `backup.yml`
> encrypts the dump on the runner to the owner's public key and stores it in a private
> Cloudflare R2 bucket, read back and compared; it is never an artifact. See
> "Off-site copy" and "Monthly restore drill" below. Where older paragraphs of this
> file say there is no off-vendor copy, that is true only until the secrets are set.

**Status:** Phase C #7 quick-win scaffold landed 2026-04-25; rewritten to
target Supabase Storage (was Cloudflare R2) on 2026-04-29 by the
storage-supabase-migration. The cron trigger is still commented out in
`wrangler.toml`; the daily backup code is shipped behind runtime guards.
The first quarterly **drill** is still TODO — read the "What MUST happen"
section at the bottom.

---

## Goals (from `docs/ROADMAP-PHASE-C.md` §7)

- **RPO ≤ 1 hour** — at most 1h of writes can be lost in a catastrophe.
- **RTO ≤ 4 hours** — from "primary is gone" to "dashboard serving
  traffic on restored stack" must take less than 4h.

> **Honest note:** the daily cron in this scaffold gives RPO = 24h, not
> 1h. We accept this for the quick-win because today's RPO is "no
> off-account backup at all" — every reduction is a win. The full RPO
> ≤ 1h target requires WAL-shipping and is tracked as Phase C #7
> finish (post-quick-win).

> **Storage trade-off (2026-04-29):** moving from R2 to Supabase Storage
> means the daily dump now lives **in the same vendor** as the primary
> Postgres — a true "Supabase region wipe" event would take both with
> it. Claimed mitigations, re-checked 2026-08-13:
> (a) ~~the `.dump` is also a download artifact on every GitHub Actions
> run for 90 days~~ — **FALSE. There is no `actions/upload-artifact` step
> in `.github/workflows/backup.yml`.** The dump is written to the runner's
> working directory and discarded when the job ends. **There is currently
> NO off-vendor copy of the backup.** This is the single largest open gap
> in this runbook; every table below that lists an "artifact" column is
> describing something that does not exist.
> (b) Supabase Pro PITR (7 days) covers the most common "oops" failure
> modes — verify in the dashboard; not checkable from source.
> (c) a quarterly off-vendor snapshot (manual download → 1Password
> attachment) — not implemented.

---

## What ships in this scaffold

Two complementary backup paths, both writing to **Supabase Storage**
(bucket `hookka-files`, private):

1. **`.github/workflows/backup.yml`** — GitHub Actions runner that does
   `pg_dump -Fc` against Supabase prod and `curl`-uploads the .dump to
   `hookka-files/backups/supabase/`. Highest fidelity. Runs daily at
   18:00 UTC + on `workflow_dispatch`.

2. **`src/api/cron/daily-backup.ts`** — a Workers `scheduled()` handler
   that does a logical SELECT-to-JSON-Lines dump and writes
   `hookka-files/backups/supabase/<date>.json.gz` via the Supabase
   Storage v1 REST API. Lower fidelity (no constraints, no sequences).
   **NOT RUNNING.** `[triggers] crons` is still commented out in
   `wrangler.toml` and Pages Functions cannot host a scheduled handler,
   so nothing invokes it. Path 1 is the only backup that actually fires.

Both would write to the same Storage prefix:
`hookka-files/backups/supabase/`. Retention: **90 days**. The prune was
designed to run inside the Workers cron; since that cron was never
provisioned, dumps accumulated unbounded until the 2026-07-03 IT-hygiene
audit. It now runs from `backup.yml`'s final step, which POSTs to the
`CRON_SECRET`-gated `POST /api/internal/backup-prune`
(`src/api/worker.ts:823`) after each successful upload — that endpoint
calls the same `pruneOldBackups` in `daily-backup.ts:151`.

---

## Step 0 — Prerequisites

* **Supabase Storage bucket bootstrap (one-time, manual):**
  1. Supabase Dashboard → Storage → New bucket
  2. Name: `hookka-files`
  3. Visibility: **Private**
  4. (Optional) Storage → Policies → confirm a `service_role can do
     anything` policy exists; service_role bypasses RLS but explicit
     policies make audits cleaner.
* **GitHub repo secrets** (set BEFORE the daily backup ever fires):
  * `PROD_DATABASE_URL` — pooler connection string for `pg_dump`. **(Corrected 2026-08-14: this said `SUPABASE_PROD_URL`, which exists in NO workflow — `backup.yml:78,94` reads `secrets.PROD_DATABASE_URL` and its own guard at `:83-85` errors on that name.)**
    Supabase dashboard → Project Settings → Database → Pooler URL.
    MUST include `?sslmode=require`.
  * `SUPABASE_PROJECT_REF` — slug before `.supabase.co` in your project
    URL. Not a hard secret on its own but kept here so prod / preview
    can swap independently.
  * `SUPABASE_SERVICE_KEY` — service_role key from Project **(Corrected 2026-08-14: the SECRET is named `SUPABASE_SERVICE_KEY` — `backup.yml:80,121,158`. `SUPABASE_SERVICE_ROLE_KEY` is only the step-local env var the workflow maps it onto, and provisioning under that name leaves the backup job failing at step 2, silently, until a restore is needed.)**
    Settings → API. Treat like a root password.
  * `CRON_SECRET` — `openssl rand -hex 32`, mirror to CF Pages.
* **Wrangler secrets** for the Workers cron path:
  * `wrangler secret put SUPABASE_SERVICE_KEY` — same service_role key
    as above. (`SUPABASE_PROJECT_REF` lives in `wrangler.toml [vars]`.)
* `pg_dump` installed on whichever runner does the .dump path. The
  GitHub Actions workflow installs **`postgresql-client-17`** from the PGDG apt
  repo (`backup.yml:59-68`). Supabase runs Postgres 17.6 and `pg_dump` **REFUSES**
  to dump a newer server, so a local client must be **17 or higher** — and on Ubuntu
  you must put `/usr/lib/postgresql/17/bin` ahead of `/usr/bin` or pg_wrapper keeps
  handing you 16. **(Corrected 2026-08-14: this said `postgresql-client-16` and
  "Postgres 16 matches Supabase's current major version" — following it produces no
  dump at all.)**

---

## Step 1 — Schedule the Workers cron (STILL NOT DONE as of 2026-08-13)

Uncomment in `wrangler.toml`:

```toml
[triggers]
crons = ["0 18 * * *"]   # 02:00 SGT daily (UTC+8)
```

> Pages Functions does **not** support `[triggers] crons` yet (private
> beta as of 2026-04). Move this entry to a sibling Worker
> (`hookka-erp-cron`) and import the handler:
>
> ```ts
> import dailyBackup from "../../hookka-erp-testing/src/api/cron/daily-backup";
> export default dailyBackup;
> ```
>
> Or wait for the Phase B SDK split, after which the API and crons
> consolidate into one Worker.

For production, consider switching to hourly:

```toml
crons = ["0 * * * *"]
```

That gets RPO from 24h to 1h with no other infrastructure change.

---

## Step 2 — `.github/workflows/backup.yml` is already wired

The repo ships the GitHub Actions workflow at
`.github/workflows/backup.yml`. It runs daily at 18:00 UTC, does
`pg_dump -Fc -Z 9` against `SUPABASE_PROD_URL`, and POSTs the .dump to
the Supabase Storage REST endpoint:

```
https://<SUPABASE_PROJECT_REF>.supabase.co/storage/v1/object/hookka-files/backups/supabase/backup-YYYY-MM-DD.dump.part-NNN

> ⚠️ **CORRECTED 2026-08-14 — the dump is uploaded SPLIT, and `backup-<date>.dump`
> is NEVER uploaded.** `backup.yml:125` does `split -b 40M -a 3 -d` and uploads
> `backup-<date>.dump.part-000`, `-001`, … plus a `.manifest`; the single-object
> endpoint returned `413 EntityTooLarge` on the ~400 MB dump, and `backup.yml:167-169`
> says asking for the whole object would 404. **The restore commands below that grep
> for `"backup-[0-9-]+.dump"` match zero part files**, so `LATEST` comes back empty
> and the download 404s — in the middle of an outage. Reassemble first:
>
> ```bash
> LATEST_DATE=$(echo "$LIST" | grep -oE 'backup-[0-9-]+.dump' | sort -u | tail -1)
> # download every ${LATEST_DATE}.part-* for that date, then:
> cat ${LATEST_DATE}.part-* > recovery.dump
> pg_restore --verbose --no-owner --no-acl --jobs=4 --dbname="$RECOVERY_DATABASE_URL" ./recovery.dump
> ```
```

Auth is `Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY`. The
workflow verifies the upload by GETting the object *info* endpoint and
checking the size sentinel (>1 KB), then runs the 90-day prune via
`POST /api/internal/backup-prune` with the `x-cron-secret` header —
so `CRON_SECRET` must be set as a repo secret or the workflow fails.

This workflow is the **only** backup that runs. The Workers cron
described as the "always-on safety net" has never been provisioned
(Step 1) — do not count it.

---

## Off-site copy (encrypted, Cloudflare R2) — added 2027-01-01

The last two steps of `backup.yml` keep a second copy of each night's dump
outside the project it protects. The in-project copy above is unchanged: same
bucket path, same 90 days. Shortening or dropping it is the owner's decision
and nothing here does it.

* **Where:** a private R2 bucket that holds backups only (shared with the
  other systems, each under its own prefix), at
  `hookka-erp/<YYYY-MM-DD>/hookka-erp-<stamp>.tgz.enc` and `.key.enc`.
* **What is in it:** the same `.dump`, plus `manifest.tsv` (the row count of
  every `public` table, read in the same snapshot as the dump) and
  `extensions.txt`.
* **Locked:** `scripts/backup-offsite.sh` packs the three files, encrypts them
  with a one-time AES-256 key and wraps that key with `BACKUP_PUBKEY`
  (RSA-OAEP, SHA-256). Only the private key opens a copy. The bucket's
  credentials read ciphertext.
* **Proved each night:** both files are downloaded again and compared byte for
  byte. A copy that does not read back the same fails the run.
* **Not set up = a red night:** on the schedule, a missing setting fails the
  run with one line, after the in-project copy and its prune are done.
* **Retention:** a lifecycle rule on the bucket (delete after 30 days). The
  workflow deletes nothing there.

Repo secrets, the same names in every system that uses the bucket:

| Secret | Value |
| --- | --- |
| `BACKUP_R2_ACCOUNT_ID` | Cloudflare account id of the bucket |
| `BACKUP_R2_ACCESS_KEY_ID` | R2 API token, Object Read & Write, that bucket only |
| `BACKUP_R2_SECRET_ACCESS_KEY` | its secret |
| `BACKUP_R2_BUCKET` | the bucket's name |
| `BACKUP_PUBKEY` | base64 (one line) of the RSA public key PEM |

Key pair, once, on the owner's machine (the private file never goes to chat,
email or a commit):

```bash
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:4096 -out backup-private.pem
openssl pkey -in backup-private.pem -pubout | base64 | tr -d '\n'   # -> BACKUP_PUBKEY
```

Open a copy by hand:

```bash
N=hookka-erp-<stamp>
openssl pkeyutl -decrypt -inkey backup-private.pem -pkeyopt rsa_padding_mode:oaep \
  -pkeyopt rsa_oaep_md:sha256 -in "$N.key.enc" -out data.key
openssl enc -d -aes-256-cbc -pbkdf2 -pass file:data.key -in "$N.tgz.enc" | tar xz
rm data.key      # offsite/ now holds the .dump, manifest.tsv, extensions.txt
```

---

## Monthly restore drill — added 2027-01-01

`.github/workflows/restore-drill.yml` runs on the 1st of each month and by
hand. It fetches the newest off-site copy, unlocks it, restores it into a
scratch Postgres 17 service container and runs **the restore script**,
`scripts/restore-drill.sh`, which:

1. refuses a target that is not on the same machine, is not empty, or is a
   different Postgres major version than the dump came from;
2. creates the roles and extensions the dump expects, then `pg_restore`s the
   schemas the manifest names (`public`);
3. compares every table's row count with `manifest.tsv` and fails on any
   table that differs or is missing.

The run also fails when the bucket is empty, when the newest copy is more than
3 days old, or when a setting is missing. The log shows table names and how
many differ, never a row or a count.

One more repo secret, read by that workflow only: `BACKUP_PRIVKEY`, the base64
(one line) of `backup-private.pem`. That puts the private key in GitHub, where
whoever can change a workflow on `main` could read it; it is the price of a
drill nobody has to remember. Without it the nightly copy still works and only
the drill fails.

The same script on a Mac, after "Open a copy by hand":

```bash
DRILL_DATABASE_URL=postgresql://postgres@localhost:5432/drill scripts/restore-drill.sh offsite
```

What the drill does NOT prove: that the app runs on the restored database
(the checklist further down), the ledger hash chain, and a restore into a new
hosted project. It proves the copy opens and every table comes back whole.

---

## Recovery procedure

### When to invoke

Any of:
* Supabase project outage > 1h with no ETA from Supabase support.
* Confirmed data corruption (e.g. a bad migration silently truncated a
  table, ledger hash chain breaks — see Phase C #2 for the chain
  detector).
* Catastrophic loss of the Cloudflare account (phishing → credential
  takeover → data wipe).

### Steps (target: 4h end-to-end)

**1. Provision a fresh Supabase project (15 min)**

```bash
# Create via Supabase dashboard or:
npx supabase projects create hookka-erp-recovery \
  --org-id <ORG> --plan pro --region ap-southeast-1
```

Capture the new connection string — call it `$RECOVERY_DATABASE_URL`.

**2. Download the most recent backup from Supabase Storage (5 min)**

Prefer the `.dump` (highest fidelity, from `.github/workflows/backup.yml`)
over `.json.gz` (logical fallback, from the Workers cron):

```bash
# List the latest dumps via the Supabase Storage v1 list endpoint.
LIST=$(curl -sS \
  -X POST "https://${SUPABASE_PROJECT_REF}.supabase.co/storage/v1/object/list/hookka-files" \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"prefix":"backups/supabase","limit":50,"sortBy":{"column":"name","order":"desc"}}')

# Pick the newest backup-*.dump filename out of the response.
LATEST=$(echo "$LIST" | grep -oE '"name":"backup-[0-9-]+\.dump"' \
  | head -1 | sed -E 's/.*"name":"(.*)".*/\1/')
echo "Restoring from: $LATEST"

# Download it.
curl -sS -o ./recovery.dump \
  "https://${SUPABASE_PROJECT_REF}.supabase.co/storage/v1/object/authenticated/hookka-files/backups/supabase/${LATEST}" \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY"

ls -lh ./recovery.dump
```

**3. Restore via `pg_restore` (45-90 min for current data size)**

```bash
pg_restore --verbose --no-owner --no-acl \
  --jobs=4 \
  --dbname=$RECOVERY_DATABASE_URL \
  ./recovery.dump
```

(If the GitHub Actions step uploaded a gzipped `.dump.gz` rather than a
raw `.dump`, `gunzip recovery.dump.gz` first. The current workflow
ships an already-zlib-compressed custom-format dump — `pg_restore`
reads that natively.)

If only `.json.gz` is available (cron path, no Node script ran):

```bash
gunzip <date>.json.gz
# Each line is {"table":"...","row":{...}}.
# scripts/restore-from-json.mjs (TODO — write during the first drill)
# replays them into a target Postgres with INSERT...ON CONFLICT DO NOTHING.
```

**4. Reapply migrations to catch up to head (5 min)**

```bash
DATABASE_URL=$RECOVERY_DATABASE_URL node scripts/apply-postgres-migrations.mjs
```

The dump is from yesterday-ish; HEAD migrations may have moved past it.

**5. Cut over Hyperdrive (5 min)**

```bash
# Update Hyperdrive's connection string to point at the recovery project
wrangler hyperdrive update HYPERDRIVE \
  --connection-string=$RECOVERY_DATABASE_URL

# Force a deploy so Pages picks up the new Hyperdrive routing
wrangler pages deploy dist --project-name=hookka-erp-testing --branch=main
```

**6. Smoke test (10 min)**

```bash
curl https://erp.hookka.com/api/pg-ping
curl https://erp.hookka.com/api/health

# Login as admin, walk the dashboard. Spot-check:
#   - Recent SO (was the last day's SOs preserved?)
#   - Open invoices (do AR totals match expectations?)
#   - Production board (any stuck job cards from the cutover?)
```

**7. Communicate (5 min)**

Post in #ops-incidents (or the equivalent) with:
* RPO actually achieved (timestamp of last preserved write).
* RTO (start-of-incident → smoke test pass).
* Known data gaps (writes between the backup timestamp and incident
  start — these are LOST and need manual recovery).

### Estimated total: 1.5-3h depending on data size

If the smoke test fails: revert Hyperdrive to original (assuming
original Supabase is reachable for read), or escalate to Cloudflare
support.

---

## What MUST happen but isn't done yet

1. **First drill.** The automated half exists since 2027-01-01 ("Monthly
   restore drill"): it proves the newest off-site copy opens and every table
   comes back with its row count. It has NOT run yet (it waits for the
   secrets). The manual half, bringing the app up on a restored project
   and timing it (the checklist below), is still to do.

2. **Hourly cron in production.** Daily cron is the quick-win RPO
   floor. Production target is ≤ 1h. Switch the Workers cron schedule
   to `0 * * * *` once the daily path has 30 days of green runs.

3. **WAL shipping.** True RPO ≤ 1h needs continuous WAL ship to off-
   account storage. Tracked as Phase C #7 finish.

4. **Backup integrity check.** Done 2027-01-01, monthly rather than nightly:
   `restore-drill.yml` restores the newest off-site copy and compares every
   table's row count with the manifest. Each night the off-site copy is read
   back and compared byte for byte.

5. **Restore-from-JSON tooling.** Currently the JSON-Lines fallback is
   a backup format, not a restore format. Write
   `scripts/restore-from-json.mjs` during the first drill if the
   primary `.dump.gz` is unavailable. (Moot until item 7 lands — the
   JSON path is not running at all.)

6. **An actual off-vendor copy.** Built 2027-01-01 ("Off-site copy"), NOT
   the `upload-artifact` step this item used to suggest (the repository is
   public). It stores nothing until the five `BACKUP_` secrets and the bucket
   exist; until then every scheduled run of `backup.yml` ends red.

7. **Provision the Workers cron, or delete `daily-backup.ts`.** The
   scheduled handler has never fired. Either give it a sibling Worker
   (`agent-heartbeat-worker/` is the working precedent: it starts the other
   timed jobs, not this one) or stop
   describing it as the "always-on safety net".

8. **Write `scripts/verify-journal-hash-chain.mjs`** — drill step 6
   references it and it does not exist.

---

## Pre-launch Restore Drill — Step-by-Step Checklist

> **Status:** TO BE EXECUTED BEFORE LAUNCH. The procedure below is what
> the operator MUST run end-to-end before flipping the production switch
> on. Numbers in the closing summary (RTO actual, last-write-preserved
> timestamp) are placeholders until the first dry run lands them.
>
> Run the drill once with the operator and a dev pair, then again solo
> 30 days later — that's how we prove the runbook stays current under
> staff turnover.

### Required GitHub repo secrets (set BEFORE the daily backup ever fires)

| Secret name                 | Where to get it                                                | Notes                                  |
| --------------------------- | -------------------------------------------------------------- | -------------------------------------- |
| `SUPABASE_PROD_URL`         | Supabase dashboard → Project Settings → Database → Pooler URL  | Must include `?sslmode=require`        |
| `SUPABASE_PROJECT_REF`      | Slug from your Supabase project URL (`<ref>.supabase.co`)      | Public-ish but kept here for env parity |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase dashboard → Project Settings → API → service_role     | Treat like a root password; bypasses RLS |
| `CRON_SECRET`               | Generate via `openssl rand -hex 32` once; mirror to CF Pages   | Used by the scheduled workflows and by `agent-heartbeat-worker/`, which starts the timed jobs (GitHub schedules are the fallback) |

`gh secret set <NAME> --body "<value>"` for each.

> **Removed (was on R2):** `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`,
> `R2_ENDPOINT`. Drop these from the repo / org-level secrets after
> the migration deploys; they're no longer referenced anywhere.

### Drill steps (target end-to-end ≤ 4 hours; record actual)

1. **Provision a fresh Supabase project (15 min).**
   - Dashboard → New project → name `hookka-erp-recovery-YYYY-MM-DD`,
     pro plan, region `ap-southeast-1`, database password from 1Password.
   - Copy the pooler connection string. Set `RECOVERY_DATABASE_URL` in
     your local shell — DO NOT commit it.

2. **Pull the latest backup from Supabase Storage (5 min).**
   ```bash
   # List the .dump files under backups/supabase/.
   LIST=$(curl -sS \
     -X POST "https://${SUPABASE_PROJECT_REF}.supabase.co/storage/v1/object/list/hookka-files" \
     -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
     -H "Content-Type: application/json" \
     -d '{"prefix":"backups/supabase","limit":50,"sortBy":{"column":"name","order":"desc"}}')

   LATEST=$(echo "$LIST" | grep -oE '"name":"backup-[0-9-]+\.dump"' \
     | head -1 | sed -E 's/.*"name":"(.*)".*/\1/')
   echo "Restoring from: $LATEST"

   curl -sS -o ./recovery.dump \
     "https://${SUPABASE_PROJECT_REF}.supabase.co/storage/v1/object/authenticated/hookka-files/backups/supabase/${LATEST}" \
     -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY"
   ```
   Verify the local file is ≥ 1 MB (a silent pg_dump truncation slips
   past the workflow's 1 KB sentinel only when the dataset is tiny).

3. **Restore via `pg_restore` (45-90 min on current dataset).**
   ```bash
   pg_restore --verbose --no-owner --no-acl --jobs=4 \
     --dbname="$RECOVERY_DATABASE_URL" \
     ./recovery.dump
   ```
   Expected non-fatal warnings: "role 'postgres' does not exist" — the
   `--no-owner` flag handles ownership remapping. ANY other error
   means the dump itself was bad; abort and investigate before
   continuing.

4. **Compare the recovery DB with the migration files (5 min).**
   ```bash
   DATABASE_URL=$RECOVERY_DATABASE_URL \
     node scripts/check-schema-applied.mjs --report
   ```
   It lists the tables and columns that are missing (names only; it does not
   list applied migrations). If migrations landed AFTER the dump timestamp,
   point `DATABASE_URL` in `.dev.vars` at the recovery DB (the applier reads
   that file, not the shell variable), then run `npm run db:migrate:supabase:dry`
   and `npm run db:migrate:supabase`. Put `.dev.vars` back afterwards.

5. **Sentinel SQL — row counts on critical tables.**
   Run against BOTH the recovery DB and a known-good production
   snapshot (use `psql "$DATABASE_URL"` for prod, `psql
   "$RECOVERY_DATABASE_URL"` for recovery). The numbers should match
   within the writes-since-last-backup tolerance.

   ```sql
   SELECT 'sales_orders'      AS t, COUNT(*) FROM sales_orders
   UNION ALL SELECT 'production_orders', COUNT(*) FROM production_orders
   UNION ALL SELECT 'job_cards',         COUNT(*) FROM job_cards
   UNION ALL SELECT 'invoices',          COUNT(*) FROM invoices
   UNION ALL SELECT 'customers',         COUNT(*) FROM customers
   UNION ALL SELECT 'fg_units',          COUNT(*) FROM fg_units
   UNION ALL SELECT 'audit_events',      COUNT(*) FROM audit_events;
   ```
   Record both result sets in the drill log.

6. **Ledger hash chain integrity (5 min).**

   > **BLOCKED 2026-08-13:** `scripts/verify-journal-hash-chain.mjs` does
   > not exist — `ls scripts/` has no journal/hash/chain script at all.
   > The hashing logic lives in `src/api/lib/journal-hash.ts`; someone
   > must write the standalone verifier before the first drill, or this
   > step has to be done by hand in SQL. Do not report this step as
   > passed by skipping it.

   ```bash
   # TODO — script does not exist yet:
   # DATABASE_URL=$RECOVERY_DATABASE_URL node scripts/verify-journal-hash-chain.mjs
   ```
   Must report 0 broken hashes. If it doesn't, the dump captured a
   write mid-transaction — escalate.

7. **Time the whole drill.**
   - Note the wall-clock from step 1 → step 6 completion.
   - Record three numbers in this runbook (replace the placeholders
     under "Recorded RTO/RPO" below):
     - **Actual RTO** = drill duration (Step 1 start → Step 6 pass)
     - **Last preserved write timestamp** = the `MAX(updated_at)` from
       sales_orders + invoices in the recovery DB
     - **Actual RPO** = current time at start of drill MINUS last
       preserved write timestamp

8. **Tear down (5 min).**
   - Suspend the recovery Supabase project (don't delete — keep it for
     30 days as a known-good snapshot).
   - Wipe the local `recovery.dump`.
   - Post the drill summary in #ops-incidents.

### Recorded RTO/RPO

| Drill date | Actual RTO | Actual RPO | Tested by | Notes                        |
| ---------- | ---------- | ---------- | --------- | ---------------------------- |
| _TBD pre-launch_ | _TBD_  | _TBD_      | _TBD_     | First drill, must-pass       |
| _90 days later_  | _TBD_  | _TBD_      | _TBD_     | Solo re-run (no pair)        |

When this table has a row with `Actual RTO ≤ 4h` AND `Actual RPO ≤ 24h`
(or 1h once hourly cron is enabled), the DR posture is verified. Until
then, treat the launch as gated on it.

---

## Supabase Point-in-Time Recovery (PITR)

> **Status:** MUST be enabled in the Supabase dashboard BEFORE the
> launch checklist closes. PITR is independent of (and complementary
> to) the Storage-resident dumps in this runbook — Supabase Pro plan
> provides up to 7 days of WAL retention so you can roll the prod
> project back to any second within that window without losing the
> dump-bridge writes.
>
> The Supabase Storage dumps are the disaster-recovery floor (the cron
> is broken, a migration corrupts a table, the prior week's backup is
> the only place a row still exists). PITR is the day-to-day "oops,
> that migration truncated a column" undo button.
>
> **Caveat after the storage-supabase-migration:** the dumps now live
> on Supabase Storage, in the same vendor as the primary database. A
> full-vendor outage takes both with it. Mitigations:
> (a) ~~GitHub Actions retains the .dump as a workflow artifact for 90
>     days, accessible via `gh run download`~~ — **NOT TRUE. Verified
>     2026-08-13: `backup.yml` has no `upload-artifact` step.** There is
>     no off-vendor floor today.
> (b) Plan a quarterly manual download → 1Password attachment for the
>     deep-doomsday case until WAL-shipping to a third vendor lands.
>     Not implemented.

### Enable / verify checklist

- [ ] Supabase dashboard → Project Settings → **Add-ons** → enable
      **Point in Time Recovery**. Pro-plan upgrade required if the
      project is on the free tier.
- [ ] Choose **7-day WAL retention** (the default Pro tier; bump to
      14 if storage budget allows).
- [ ] Verify by going to **Database → Backups → Point in Time
      Recovery** — the panel should show "Available recovery window:
      now − 7 days". Take a screenshot, paste into the drill log.
- [ ] Document the on-call procedure: WHO clicks the PITR button, WHO
      authorizes the rollback, what the cutoff for "use PITR vs
      reverse the bad write manually" is.

### How PITR vs Storage dumps relate

> The "GitHub Actions artifact" column below describes a layer that
> **does not exist** (verified 2026-08-13). It is kept struck-through
> rather than deleted so nobody re-derives it as a fact. Read the third
> column as "what we would have if item 6 under 'What MUST happen' were
> done".

| Failure mode                                  | Use PITR              | Use Storage dump       | ~~GitHub Actions artifact~~ (absent) |
| --------------------------------------------- | --------------------- | ---------------------- | ----------------------- |
| Bad migration / dropped column / typo'd UPDATE | Yes (within 7 days)  | No (overkill — 24h granularity) | n/a |
| > 7-day-old data corruption notice            | No (out of window)    | Yes (90-day retention) | ~~Yes~~ — no artifact exists |
| Supabase project hard-deleted / billing lapse | No (data is gone)     | No (Storage is gone too) | **NOTHING. Total loss.** |
| Workflow upload failed silently for a week    | Yes (PITR independent)| Possibly stale         | ~~Yes~~ — no artifact exists |

Only **two** layers actually exist (PITR + the Supabase-resident dump),
and they share a vendor. The row that used to read "Yes — last off-vendor
copy" is the reason this correction matters: in the hard-delete /
billing-lapse scenario there is currently no recovery path at all.

---

*Last updated Sprint 4 (2026-04-29).*
