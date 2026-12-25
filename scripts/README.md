# scripts/

Maintenance + CI scripts. Run from the repo root.

## check-schema-applied.mjs

Database check before a release. Reads every `migrations-postgres/*.sql` file in
order (CREATE TABLE columns, ADD COLUMN, minus later drops and renames) and
compares tables and columns with the live `information_schema.columns`. Read-only.

A missing name that the code creates on first use (`CREATE TABLE IF NOT EXISTS` /
`ADD COLUMN IF NOT EXISTS` in `src/`) is a note. A missing name nothing creates
fails the check. The parsing is in `scripts/lib/schema-applied.mjs`.

`.github/workflows/deploy.yml` runs it on a push to `main`, before the publish
step, with the `PROD_DATABASE_URL` secret.

Env: `DATABASE_URL`. Without it the script exits 1 in every mode.

```sh
# exit 1 when something is missing and nothing creates it
DATABASE_URL=postgres://... node scripts/check-schema-applied.mjs

# print everything, exit 0
DATABASE_URL=postgres://... node scripts/check-schema-applied.mjs --report

# print what would fail, exit 0
DATABASE_URL=postgres://... node scripts/check-schema-applied.mjs --dry-run
```

## apply-postgres-migrations.mjs

Applies every migration in `migrations-postgres/` against `DATABASE_URL`.
Drops & recreates `public` schema - pass `--reset` to confirm against a
populated DB.

## apply-missing-migrations-2026-04-27.sql

One-shot catch-up bundle for the 9 tables the schema-diff agent (commit
`bfb7c2c`) flagged as declared in `migrations-postgres/` but missing from
live Supabase Postgres: `audit_events`, `file_assets`, `ledger_journal_entries`,
`mdm_review_queue`, `oauth_identities`, `permissions`, `role_permissions`,
`roles`, `worker_sessions`.

Concatenates migrations 0045 / 0046 / 0048 / 0051 / 0052 / 0053 / 0055 with
`-- === <filename> ===` split markers. Every `CREATE TABLE` / `CREATE INDEX`
already uses `IF NOT EXISTS` and every `INSERT` uses `ON CONFLICT DO NOTHING`,
so the file is idempotent and safe to re-run.

Apply by pasting into the Supabase SQL Editor (Project → SQL Editor → New
query) and clicking Run. If a single block errors, copy from the preceding
`-- === ... ===` marker to the next one and re-run that slice in isolation.
